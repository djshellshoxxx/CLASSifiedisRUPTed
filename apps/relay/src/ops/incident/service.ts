// Core service for F16.S03.M02 (PS-131) Incident Records: severity matrix, append-only timeline with
// single-shot hash-preserving redaction, secret-pattern scanning, jurisdiction breach SLA,
// signed user notices, containment/closure gates, SLA sweep, and deterministic detection hooks.
import {
  actorKey,
  appError,
  codePointLength,
  createSystemClock,
  createUuidV7Generator,
  err,
  ok,
  toIso,
  type Actor,
  type AppError,
  type Clock,
  type Logger,
  type MetricsRegistry,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  canonicalizeBytes,
  encodeBase64url,
  sha256Base64url,
  type AuditService,
} from '@classrup/security';
import { securityIncidentErrors } from './errors.ts';
import {
  DEFAULT_BREACH_NOTIFICATION_HOURS,
  HOOK_LOW_SEV_HOURLY_CAP,
  INCIDENT_LIST_MAX_LIMIT,
  INCIDENT_NOTICE_SCHEMA_ID,
  MAX_BREACH_NOTIFICATION_HOURS,
  MAX_RELATED_REFS,
  MAX_SEVERITY_HISTORY,
  MAX_TIMELINE_ROWS,
  MIN_BREACH_NOTIFICATION_HOURS,
  NOTIFICATION_DECISION_DUE_MS,
  OPERATOR_COMMANDS_PER_HOUR_LIMIT,
  REASON_MAX_CP,
  REASON_MIN_CP,
  SLA_TARGETS_MS,
  TIMELINE_TEXT_MAX_CP,
  TITLE_MAX_CP,
  TITLE_MIN_CP,
  computeRedactionHash,
  containsSecretPattern,
  incidentMachine,
  incidentMetaRepo,
  incidentRepo,
  incidentTimelineRepo,
  type AnnotateIncidentInput,
  type BreachNoticeBasis,
  type CloseIncidentInput,
  type ContainIncidentInput,
  type GetIncidentInput,
  type IncidentCategory,
  type IncidentClosedEventPayload,
  type IncidentDataClass,
  type IncidentNoticeDeliveryPort,
  type IncidentNoticeSigner,
  type IncidentNoticeStatement,
  type IncidentOpenedEventPayload,
  type IncidentRecord,
  type IncidentSeverity,
  type IncidentTimelineRow,
  type JurisdictionProfileResolverPort,
  type ListIncidentsInput,
  type NotifyIncidentInput,
  type OpenIncidentInput,
  type RedactIncidentEntryInput,
  type ResolveIncidentInput,
  type TimelineKind,
  type TriageIncidentInput,
} from './types.ts';

const HOUR_MS = 3_600_000;
const TEN_MINUTES_MS = 10 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const UNVERIFIED_CLAIM_RE = /\bno\s+(?:user\s+|personal\s+)?data\s+was\s+(?:accessed|exposed|leaked|compromised)\b/i;

export interface IncidentServiceOptions {
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  readonly nextId?: () => string;
  readonly audit?: AuditService;
  readonly jurisdictionResolver?: JurisdictionProfileResolverPort;
  readonly noticeDelivery?: IncidentNoticeDeliveryPort;
  readonly noticeSigner?: IncidentNoticeSigner;
  readonly relayId?: string;
}

export interface IncidentMutationResult<T> {
  readonly data: T;
  readonly openedEvent?: IncidentOpenedEventPayload;
  readonly closedEvent?: IncidentClosedEventPayload;
}

export interface OpenIncidentOutput {
  readonly incidentId: string;
  readonly severity: IncidentSeverity;
  readonly status: 'detected';
  readonly notificationDueAt: string | null;
  readonly revision: number;
}

export interface TriageIncidentOutput {
  readonly incidentId: string;
  readonly revision: number;
  readonly severity: IncidentSeverity;
  readonly status: 'triaged';
}

export interface AnnotateIncidentOutput {
  readonly incidentId: string;
  readonly revision: number;
  readonly entrySeq: number;
  readonly timelineLength: number;
}

export interface ContainIncidentOutput {
  readonly incidentId: string;
  readonly revision: number;
  readonly containedAt: string;
}

export interface ResolveIncidentOutput {
  readonly incidentId: string;
  readonly revision: number;
  readonly resolvedAt: string;
}

export interface NotifyIncidentOutput {
  readonly incidentId: string;
  readonly revision: number;
  readonly noticeStatementCid?: string;
  readonly noticeDelivered: number;
  readonly noticePending: number;
}

export interface RedactIncidentEntryOutput {
  readonly incidentId: string;
  readonly entrySeq: number;
  readonly redactedHash: string;
  readonly revision: number;
}

export interface CloseIncidentOutput {
  readonly incidentId: string;
  readonly revision: number;
  readonly closedAt: string;
}

export interface IncidentWithTimeline extends IncidentRecord {
  readonly timeline: readonly IncidentTimelineRow[];
}

export interface IncidentService {
  open(
    tx: WriteScope,
    tenantId: string,
    actor: Actor,
    input: OpenIncidentInput,
  ): Promise<Result<IncidentMutationResult<OpenIncidentOutput>, AppError>>;
  triage(
    tx: WriteScope,
    actor: Actor,
    input: TriageIncidentInput,
  ): Result<TriageIncidentOutput, AppError>;
  annotate(
    tx: WriteScope,
    actor: Actor,
    input: AnnotateIncidentInput,
  ): Result<AnnotateIncidentOutput, AppError>;
  contain(
    tx: WriteScope,
    actor: Actor,
    input: ContainIncidentInput,
  ): Result<ContainIncidentOutput, AppError>;
  resolve(
    tx: WriteScope,
    actor: Actor,
    input: ResolveIncidentInput,
  ): Result<ResolveIncidentOutput, AppError>;
  notify(
    tx: WriteScope,
    actor: Actor,
    input: NotifyIncidentInput,
  ): Promise<Result<NotifyIncidentOutput, AppError>>;
  redactEntry(
    tx: WriteScope,
    actor: Actor,
    input: RedactIncidentEntryInput,
  ): Result<RedactIncidentEntryOutput, AppError>;
  close(
    tx: WriteScope,
    actor: Actor,
    input: CloseIncidentInput,
  ): Result<IncidentMutationResult<CloseIncidentOutput>, AppError>;
  list(
    scope: ReadScope,
    actor: Actor,
    input?: ListIncidentsInput,
  ): Result<{ readonly items: readonly IncidentRecord[]; readonly nextCursor?: string }, AppError>;
  get(
    scope: ReadScope,
    actor: Actor,
    input: GetIncidentInput,
  ): Result<{ readonly incident: IncidentWithTimeline }, AppError>;
  /** Evaluates SLA acknowledgement, containment, and notification deadlines without changing incident status. */
  sweepSlas(tx: WriteScope): Result<{ readonly breachesRecorded: number }, AppError>;
  /** Deterministic detection hook processor for all 8 consumed relay events. */
  handleDetectionSignal(
    tx: WriteScope,
    tenantId: string,
    signal:
      | { readonly type: 'platform.relay_identity.rotated'; readonly change: 'rotated' | 'revoked'; readonly reason?: string; readonly relayId: string }
      | { readonly type: 'security.key.revoked'; readonly reason: string; readonly relationship: string; readonly keyId: string }
      | { readonly type: 'moderation.rate.exceeded'; readonly rateClass: string; readonly prefixHash: string }
      | { readonly type: 'federation.record.rejected'; readonly peerId: string }
      | { readonly type: 'federation.peer.suspended'; readonly peerId: string; readonly reason?: string }
      | { readonly type: 'identity.session.revoked'; readonly sessionId?: string }
      | { readonly type: 'security.role.assigned'; readonly role: string; readonly breakGlass?: boolean }
      | { readonly type: 'security.role.revoked'; readonly role: string; readonly lastAdmin?: boolean },
  ): Promise<Result<IncidentMutationResult<{ readonly opened: boolean; readonly incidentId?: string; readonly overflowed?: boolean }>, AppError>>;
}

function padSeq(seq: number): string {
  return String(seq).padStart(6, '0');
}

function hasRelayOperatorOrAdmin(actor: Actor): boolean {
  if (actor.kind === 'anonymous' || actor.kind === 'system') return false;
  return actor.roles.includes('relay_operator') || actor.roles.includes('admin');
}

function hasRelayAdmin(actor: Actor): boolean {
  if (actor.kind === 'anonymous' || actor.kind === 'system') return false;
  return actor.roles.includes('admin');
}

function hasDataClassAboveP1(classes: readonly IncidentDataClass[]): boolean {
  return classes.some((c) => c === 'P2' || c === 'P3' || c === 'P4');
}

function actorHashOf(actor: Actor, audit?: AuditService): string {
  const id = actorKey(actor);
  return audit ? audit.actorKeyFor(id) : `actor:${id}`;
}

export function createIncidentService(options: IncidentServiceOptions = {}): IncidentService {
  const clock = options.clock ?? createSystemClock();
  const idGen = createUuidV7Generator({ now: () => clock.now() });
  const nextId = options.nextId ?? (() => idGen.next());
  const relayId = options.noticeSigner?.relayId ?? options.relayId ?? 'relay:local';

  const enforceOperatorRateLimit = (tx: WriteScope, actor: Actor): Result<void, AppError> => {
    if (actor.kind === 'system') return ok(undefined);
    const nowMs = clock.now();
    const key = `rate:op:${actorKey(actor)}`;
    const repo = tx.repo(incidentMetaRepo);
    const existing = repo.get(key);
    const recent = (existing?.data.timestamps ?? []).filter((ts) => nowMs - ts < HOUR_MS);
    if (recent.length >= OPERATOR_COMMANDS_PER_HOUR_LIMIT) {
      return err(appError('RATE_LIMITED', { params: { limit: OPERATOR_COMMANDS_PER_HOUR_LIMIT, windowMs: HOUR_MS } }));
    }
    const put = repo.put(key, { id: key, timestamps: [...recent, nowMs] }, { expectedRevision: existing?.revision ?? 0 });
    return put.ok ? ok(undefined) : put;
  };

  const appendTimelineRow = (
    tx: WriteScope,
    incident: IncidentRecord,
    params: {
      readonly kind: TimelineKind;
      readonly text: string;
      readonly actorKeyHash: string;
      readonly at?: string;
    },
  ): Result<IncidentTimelineRow, AppError> => {
    // V05: max 500 timeline rows per incident
    if (incident.timelineLength >= MAX_TIMELINE_ROWS) {
      return err(appError('PAYLOAD_TOO_LARGE', { params: { maxTimelineRows: MAX_TIMELINE_ROWS } }));
    }
    // V01: timeline text <= 1000 code points + secret scan
    if (codePointLength(params.text) > TIMELINE_TEXT_MAX_CP) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'text', code: 'TEXT_TOO_LONG' }] }));
    }
    if (containsSecretPattern(params.text)) {
      return err(securityIncidentErrors.make('SECURITY_INCIDENT_SECRET_IN_TEXT', { params: { field: 'text' } }));
    }

    const seq = incident.timelineLength + 1;
    const seqKey = padSeq(seq);
    const rowId = `${incident.id}:${seqKey}`;
    const row: IncidentTimelineRow = {
      incidentId: incident.id,
      seq,
      seqKey,
      at: params.at ?? clock.iso(),
      actorKeyHash: params.actorKeyHash,
      kind: params.kind,
      text: params.text,
      redactedHash: null,
    };
    const put = tx.repo(incidentTimelineRepo).put(rowId, row, { expectedRevision: 0 });
    return put.ok ? ok(row) : put;
  };

  const findOpenByCategoryScope = (
    scope: ReadScope,
    category: IncidentCategory,
    incidentScope: string,
  ): Result<{ readonly id: string; readonly revision: number; readonly data: IncidentRecord } | undefined, AppError> => {
    const page = scope.repo(incidentRepo).query({ where: { openKey: `${category}|${incidentScope}` }, limit: 5 });
    if (!page.ok) return page;
    const hit = page.value.items.find((r) => r.data.status !== 'closed');
    return ok(hit ? { id: hit.id, revision: hit.revision, data: hit.data } : undefined);
  };

  const open: IncidentService['open'] = async (tx, tenantId, actor, input) => {
    // Authorization: relay_operator / admin for manual; system allowed ONLY for hook open (T07)
    if (actor.kind === 'system') {
      if (input.source !== 'hook') {
        return err(appError('FORBIDDEN', { params: { reason: 'system_hook_only' } }));
      }
    } else if (!hasRelayOperatorOrAdmin(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }

    const rateRes = enforceOperatorRateLimit(tx, actor);
    if (!rateRes.ok) return rateRes;

    // V01: title length 5..140 code points + secret scan
    const titleLen = codePointLength(input.title.trim());
    if (titleLen < TITLE_MIN_CP || titleLen > TITLE_MAX_CP) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'title', code: 'TITLE_LENGTH_OUT_OF_RANGE' }] }));
    }
    if (containsSecretPattern(input.title)) {
      return err(securityIncidentErrors.make('SECURITY_INCIDENT_SECRET_IN_TEXT', { params: { field: 'title' } }));
    }
    // V05: max 50 relatedRefs
    const relatedRefs = input.relatedRefs ?? [];
    if (relatedRefs.length > MAX_RELATED_REFS) {
      return err(appError('PAYLOAD_TOO_LARGE', { params: { maxRelatedRefs: MAX_RELATED_REFS } }));
    }

    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    const actorHash = actorHashOf(actor, options.audit);

    // Deduplicate open incident per (category, scope) for hook detections
    if (input.source === 'hook') {
      const existingOpenRes = findOpenByCategoryScope(tx, input.category, input.scope);
      if (!existingOpenRes.ok) return existingOpenRes;
      if (existingOpenRes.value) {
        const cur = existingOpenRes.value.data;
        const rowRes = appendTimelineRow(tx, cur, {
          kind: 'detection',
          text: `Repeated detection trigger: ${input.title.trim()}`,
          actorKeyHash: actorHash,
          at: nowIso,
        });
        if (!rowRes.ok) return rowRes;
        const mergedRefs = [...new Set([...cur.relatedRefs, ...relatedRefs])].slice(0, MAX_RELATED_REFS);
        const updated: IncidentRecord = {
          ...cur,
          timelineLength: cur.timelineLength + 1,
          relatedRefs: mergedRefs,
          revision: existingOpenRes.value.revision + 1,
        };
        const put = tx.repo(incidentRepo).put(existingOpenRes.value.id, updated, { expectedRevision: existingOpenRes.value.revision });
        if (!put.ok) return put;
        return ok({
          data: {
            incidentId: updated.id,
            severity: updated.severity,
            status: 'detected',
            notificationDueAt: updated.notificationDueAt,
            revision: put.value.revision,
          },
        });
      }

      // Hook cap: SEV1 & SEV2 NEVER capped; >20 SEV3/SEV4 per hour collapse into one open detection_overflow SEV2 incident (T15)
      if (input.severity === 'SEV3' || input.severity === 'SEV4') {
        const capKey = `hook_low_sev:${relayId}`;
        const capMeta = tx.repo(incidentMetaRepo).get(capKey);
        const recentHooks = (capMeta?.data.timestamps ?? []).filter((ts) => nowMs - ts < HOUR_MS);
        if (recentHooks.length >= HOOK_LOW_SEV_HOURLY_CAP) {
          options.metrics?.counter({ name: 'classrup_security_incident_hook_overflow_total', help: 'Hook overflow count.' }).inc();
          const overflowRes = findOpenByCategoryScope(tx, 'detection_overflow', 'relay_hooks');
          if (!overflowRes.ok) return overflowRes;
          if (overflowRes.value) {
            const cur = overflowRes.value.data;
            const rowRes = appendTimelineRow(tx, cur, {
              kind: 'detection',
              text: `Overflow (${input.severity} ${input.category} ${input.scope}): ${input.title.trim()}`,
              actorKeyHash: actorHash,
              at: nowIso,
            });
            if (!rowRes.ok) return rowRes;
            const updated: IncidentRecord = {
              ...cur,
              timelineLength: cur.timelineLength + 1,
              revision: overflowRes.value.revision + 1,
            };
            const put = tx.repo(incidentRepo).put(overflowRes.value.id, updated, { expectedRevision: overflowRes.value.revision });
            if (!put.ok) return put;
            return ok({
              data: {
                incidentId: updated.id,
                severity: updated.severity,
                status: 'detected',
                notificationDueAt: updated.notificationDueAt,
                revision: put.value.revision,
              },
            });
          }
          // Open the single detection_overflow SEV2 incident
          return open(tx, tenantId, actor, {
            title: `Detection hook overflow (${input.category} / ${input.scope})`,
            category: 'detection_overflow',
            severity: 'SEV2',
            scope: 'relay_hooks',
            affectedDataClasses: input.affectedDataClasses,
            source: 'hook',
            relatedRefs: input.relatedRefs,
          });
        }
        const putCap = tx.repo(incidentMetaRepo).put(
          capKey,
          { id: capKey, timestamps: [...recentHooks, nowMs] },
          { expectedRevision: capMeta?.revision ?? 0 },
        );
        if (!putCap.ok) return putCap;
      }
    }

    // Resolve breachNotificationHours ONLY when affectedDataClasses include a class above P1 (T20)
    const dataClasses = [...new Set(input.affectedDataClasses ?? [])];
    let notificationDueAt: string | null = null;
    let breachNoticeBasis: BreachNoticeBasis | undefined;
    let notificationDecision: 'pending' | undefined;

    if (hasDataClassAboveP1(dataClasses)) {
      notificationDecision = 'pending';
      if (options.jurisdictionResolver) {
        const resolved = await options.jurisdictionResolver.resolve();
        const rawHours = resolved.effective.breachNotificationHours ?? DEFAULT_BREACH_NOTIFICATION_HOURS;
        const hours = Math.min(MAX_BREACH_NOTIFICATION_HOURS, Math.max(MIN_BREACH_NOTIFICATION_HOURS, Math.trunc(rawHours)));
        notificationDueAt = toIso(nowMs + hours * HOUR_MS);
        breachNoticeBasis = {
          sources: resolved.sources.slice(0, 3).map((s) => ({
            profileRef: { publisherId: s.profileRef.publisherId, code: s.profileRef.code },
            version: s.version,
          })),
          breachNotificationHours: hours,
          fallback: resolved.fallback || resolved.effective.breachNotificationHours === undefined,
        };
      } else {
        notificationDueAt = toIso(nowMs + DEFAULT_BREACH_NOTIFICATION_HOURS * HOUR_MS);
        breachNoticeBasis = {
          sources: [],
          breachNotificationHours: DEFAULT_BREACH_NOTIFICATION_HOURS,
          fallback: true,
        };
      }
    }

    const id = nextId();
    const draft: IncidentRecord = {
      id,
      tenantId,
      title: input.title.trim(),
      category: input.category,
      severity: input.severity,
      severityHistory: [{ severity: input.severity, reason: `Opened (${input.source})`, actorKeyHash: actorHash, at: nowIso }],
      status: 'detected',
      scope: input.scope,
      affectedDataClasses: dataClasses,
      ...(input.affectedUsersEstimate !== undefined ? { affectedUsersEstimate: input.affectedUsersEstimate } : {}),
      containmentSteps: [],
      timelineLength: 0,
      detectedAt: nowIso,
      ...(notificationDecision !== undefined ? { notificationDecision } : {}),
      notificationDueAt,
      ...(breachNoticeBasis !== undefined ? { breachNoticeBasis } : {}),
      noticeDelivered: 0,
      noticePending: 0,
      relatedRefs: [...relatedRefs],
      source: input.source,
      slaBreachesRecorded: [],
      revision: 1,
    };

    const initialRow = appendTimelineRow(tx, draft, {
      kind: 'detection',
      text: `Incident opened [${input.severity}/${input.category}]: ${input.title.trim()}`,
      actorKeyHash: actorHash,
      at: nowIso,
    });
    if (!initialRow.ok) return initialRow;

    const record: IncidentRecord = { ...draft, timelineLength: 1 };
    const put = tx.repo(incidentRepo).put(id, record, { expectedRevision: 0 });
    if (!put.ok) return put;

    options.logger?.info('incident.opened', { incidentId: id, category: input.category, severity: input.severity });
    options.metrics?.counter({ name: 'classrup_security_incidents_total', help: 'Security incidents.', labels: ['code', 'outcome'] }).inc({ code: input.severity, outcome: 'opened' });

    return ok({
      data: {
        incidentId: id,
        severity: input.severity,
        status: 'detected',
        notificationDueAt,
        revision: put.value.revision,
      },
      openedEvent: {
        incidentId: id,
        category: input.category,
        severity: input.severity,
        scope: input.scope,
        source: input.source,
        notificationDueAt,
      },
    });
  };

  const triage: IncidentService['triage'] = (tx, actor, input) => {
    if (!hasRelayOperatorOrAdmin(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    const rateRes = enforceOperatorRateLimit(tx, actor);
    if (!rateRes.ok) return rateRes;

    if (containsSecretPattern(input.reason)) {
      return err(securityIncidentErrors.make('SECURITY_INCIDENT_SECRET_IN_TEXT', { params: { field: 'reason' } }));
    }

    const stored = tx.repo(incidentRepo).get(input.incidentId);
    if (!stored) return err(appError('NOT_FOUND', { params: { incidentId: input.incidentId } }));
    if (stored.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, currentRevision: stored.revision } }));
    }

    const cur = stored.data;
    const event = cur.status === 'resolved' ? 'reopen' : 'triage';
    const nextStatus = incidentMachine.next(cur.status, event);
    if (!nextStatus.ok) return nextStatus;

    const nowIso = clock.iso();
    const actorHash = actorHashOf(actor, options.audit);
    const nextHistory =
      cur.severity !== input.severity || event === 'reopen'
        ? [
            ...cur.severityHistory,
            { severity: input.severity, reason: input.reason.trim(), actorKeyHash: actorHash, at: nowIso },
          ].slice(-MAX_SEVERITY_HISTORY)
        : cur.severityHistory;

    const rowRes = appendTimelineRow(tx, cur, {
      kind: 'triage',
      text: `Triaged to ${input.severity}: ${input.reason.trim()}`,
      actorKeyHash: actorHash,
      at: nowIso,
    });
    if (!rowRes.ok) return rowRes;

    const updated: IncidentRecord = {
      ...cur,
      severity: input.severity,
      severityHistory: nextHistory,
      status: 'triaged',
      triagedAt: cur.triagedAt ?? nowIso,
      ...(input.commanderKeyHash !== undefined ? { commanderKeyHash: input.commanderKeyHash } : {}),
      timelineLength: cur.timelineLength + 1,
      revision: stored.revision + 1,
    };

    const put = tx.repo(incidentRepo).put(stored.id, updated, { expectedRevision: stored.revision });
    if (!put.ok) return put;

    return ok({
      incidentId: updated.id,
      revision: put.value.revision,
      severity: updated.severity,
      status: 'triaged',
    });
  };

  const annotate: IncidentService['annotate'] = (tx, actor, input) => {
    if (!hasRelayOperatorOrAdmin(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    const rateRes = enforceOperatorRateLimit(tx, actor);
    if (!rateRes.ok) return rateRes;

    const stored = tx.repo(incidentRepo).get(input.incidentId);
    if (!stored) return err(appError('NOT_FOUND', { params: { incidentId: input.incidentId } }));
    if (stored.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, currentRevision: stored.revision } }));
    }
    if (stored.data.status === 'closed') {
      return err(appError('CONFLICT_STATE', { params: { reason: 'closed_incident_immutable' } }));
    }

    const nowIso = clock.iso();
    const actorHash = actorHashOf(actor, options.audit);
    const rowRes = appendTimelineRow(tx, stored.data, {
      kind: input.kind,
      text: input.text,
      actorKeyHash: actorHash,
      at: nowIso,
    });
    if (!rowRes.ok) return rowRes;

    const updated: IncidentRecord = {
      ...stored.data,
      timelineLength: stored.data.timelineLength + 1,
      revision: stored.revision + 1,
    };
    const put = tx.repo(incidentRepo).put(stored.id, updated, { expectedRevision: stored.revision });
    if (!put.ok) return put;

    return ok({
      incidentId: updated.id,
      revision: put.value.revision,
      entrySeq: rowRes.value.seq,
      timelineLength: updated.timelineLength,
    });
  };

  const contain: IncidentService['contain'] = (tx, actor, input) => {
    if (!hasRelayOperatorOrAdmin(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    const rateRes = enforceOperatorRateLimit(tx, actor);
    if (!rateRes.ok) return rateRes;

    const stepsList = Array.isArray(input.steps) ? input.steps : [input.steps];
    const joinedSteps = stepsList.map((s) => s.trim()).filter(Boolean);
    if (joinedSteps.length === 0) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'steps', code: 'CONTAINMENT_STEPS_REQUIRED' }] }));
    }
    for (const step of joinedSteps) {
      if (containsSecretPattern(step)) {
        return err(securityIncidentErrors.make('SECURITY_INCIDENT_SECRET_IN_TEXT', { params: { field: 'steps' } }));
      }
    }

    const stored = tx.repo(incidentRepo).get(input.incidentId);
    if (!stored) return err(appError('NOT_FOUND', { params: { incidentId: input.incidentId } }));
    if (stored.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, currentRevision: stored.revision } }));
    }

    const cur = stored.data;
    const nextStatus = incidentMachine.next(cur.status, 'contain');
    if (!nextStatus.ok) return nextStatus;

    // V03: SEV1 or SEV2 incidents MUST have a commander before moving to contained
    if ((cur.severity === 'SEV1' || cur.severity === 'SEV2') && !cur.commanderKeyHash) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'commanderKeyHash', code: 'COMMANDER_REQUIRED_FOR_CONTAINMENT' }] }));
    }

    const nowIso = clock.iso();
    const actorHash = actorHashOf(actor, options.audit);
    const summaryText = `Contained: ${joinedSteps.join('; ')}`;
    const rowRes = appendTimelineRow(tx, cur, {
      kind: 'containment',
      text: summaryText.slice(0, TIMELINE_TEXT_MAX_CP),
      actorKeyHash: actorHash,
      at: nowIso,
    });
    if (!rowRes.ok) return rowRes;

    const updated: IncidentRecord = {
      ...cur,
      status: 'contained',
      containedAt: nowIso,
      containmentSteps: [...cur.containmentSteps, ...joinedSteps].slice(0, 50),
      timelineLength: cur.timelineLength + 1,
      revision: stored.revision + 1,
    };
    const put = tx.repo(incidentRepo).put(stored.id, updated, { expectedRevision: stored.revision });
    if (!put.ok) return put;

    return ok({
      incidentId: updated.id,
      revision: put.value.revision,
      containedAt: nowIso,
    });
  };

  const resolve: IncidentService['resolve'] = (tx, actor, input) => {
    if (!hasRelayOperatorOrAdmin(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    const rateRes = enforceOperatorRateLimit(tx, actor);
    if (!rateRes.ok) return rateRes;

    if (containsSecretPattern(input.summary)) {
      return err(securityIncidentErrors.make('SECURITY_INCIDENT_SECRET_IN_TEXT', { params: { field: 'summary' } }));
    }

    const stored = tx.repo(incidentRepo).get(input.incidentId);
    if (!stored) return err(appError('NOT_FOUND', { params: { incidentId: input.incidentId } }));
    if (stored.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, currentRevision: stored.revision } }));
    }

    const cur = stored.data;
    const nextStatus = incidentMachine.next(cur.status, 'resolve');
    if (!nextStatus.ok) return nextStatus;

    const nowIso = clock.iso();
    const actorHash = actorHashOf(actor, options.audit);
    const rowRes = appendTimelineRow(tx, cur, {
      kind: 'resolution',
      text: `Resolved: ${input.summary.trim()}`,
      actorKeyHash: actorHash,
      at: nowIso,
    });
    if (!rowRes.ok) return rowRes;

    const updated: IncidentRecord = {
      ...cur,
      status: 'resolved',
      resolvedAt: nowIso,
      timelineLength: cur.timelineLength + 1,
      revision: stored.revision + 1,
    };
    const put = tx.repo(incidentRepo).put(stored.id, updated, { expectedRevision: stored.revision });
    if (!put.ok) return put;

    return ok({
      incidentId: updated.id,
      revision: put.value.revision,
      resolvedAt: nowIso,
    });
  };

  const notify: IncidentService['notify'] = async (tx, actor, input) => {
    // Authorization: admin ONLY
    if (!hasRelayAdmin(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_admin_required' } }));
    }
    const rateRes = enforceOperatorRateLimit(tx, actor);
    if (!rateRes.ok) return rateRes;

    if (containsSecretPattern(input.reason) || (input.noticeText !== undefined && containsSecretPattern(input.noticeText))) {
      return err(securityIncidentErrors.make('SECURITY_INCIDENT_SECRET_IN_TEXT', { params: { field: 'noticeText' } }));
    }

    const stored = tx.repo(incidentRepo).get(input.incidentId);
    if (!stored) return err(appError('NOT_FOUND', { params: { incidentId: input.incidentId } }));
    if (stored.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, currentRevision: stored.revision } }));
    }
    const cur = stored.data;
    if (cur.status === 'closed') {
      return err(appError('CONFLICT_STATE', { params: { reason: 'closed_incident_immutable' } }));
    }

    const nowIso = clock.iso();
    const actorHash = actorHashOf(actor, options.audit);
    let noticeStatementCid = cur.noticeStatementCid;
    let noticeDelivered = cur.noticeDelivered;
    let noticePending = cur.noticePending;

    if (input.decision === 'notify_users') {
      const userActions = input.userActions ?? (input.noticeText ? ['Review relay incident notice and rotate device keys if affected.'] : []);
      const evidenceRefs = input.evidenceRefs ?? [];
      // V07: notice must list user actions & no unverified claims ("no data was accessed") without evidenceRefs
      if (userActions.length === 0) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'userActions', code: 'USER_ACTIONS_REQUIRED' }] }));
      }
      if (input.noticeText && UNVERIFIED_CLAIM_RE.test(input.noticeText) && evidenceRefs.length === 0) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'noticeText', code: 'UNVERIFIED_CLAIM_REQUIRES_EVIDENCE' }] }));
      }

      const body: Omit<IncidentNoticeStatement, 'sig'> = {
        schema: INCIDENT_NOTICE_SCHEMA_ID,
        relayId,
        incidentId: cur.id,
        issuedAt: nowIso,
        category: cur.category,
        dataClasses: cur.affectedDataClasses,
        userActions,
        contact: options.noticeSigner?.contact ?? 'security@relay.local',
        evidenceRefs,
        ...(input.noticeText !== undefined ? { summary: input.noticeText } : {}),
        ...(options.noticeSigner?.successorOf !== undefined ? { successorOf: options.noticeSigner.successorOf } : {}),
      };
      const sigBytes = options.noticeSigner
        ? await options.noticeSigner.sign(canonicalizeBytes(body))
        : new Uint8Array(64);
      const statement: IncidentNoticeStatement = { ...body, sig: encodeBase64url(sigBytes) };
      noticeStatementCid = `sha256-${sha256Base64url(canonicalizeBytes(statement))}`;

      const audience = input.audience ?? [];
      if (options.noticeDelivery) {
        const delivery = await options.noticeDelivery.deliver({ statement, cid: noticeStatementCid, audience });
        noticeDelivered = delivery.delivered;
        noticePending = delivery.pending;
      } else {
        noticeDelivered = audience.length;
        noticePending = 0;
      }
    }

    const rowRes = appendTimelineRow(tx, cur, {
      kind: 'decision',
      text: `Notification decision: ${input.decision} (${input.reason.trim()})`,
      actorKeyHash: actorHash,
      at: nowIso,
    });
    if (!rowRes.ok) return rowRes;

    const updated: IncidentRecord = {
      ...cur,
      notificationDecision: input.decision,
      ...(noticeStatementCid !== undefined ? { noticeStatementCid } : {}),
      noticeDelivered,
      noticePending,
      timelineLength: cur.timelineLength + 1,
      revision: stored.revision + 1,
    };
    const put = tx.repo(incidentRepo).put(stored.id, updated, { expectedRevision: stored.revision });
    if (!put.ok) return put;

    return ok({
      incidentId: updated.id,
      revision: put.value.revision,
      ...(noticeStatementCid !== undefined ? { noticeStatementCid } : {}),
      noticeDelivered,
      noticePending,
    });
  };

  const redactEntry: IncidentService['redactEntry'] = (tx, actor, input) => {
    // Authorization: relay-scope admin ONLY (T11)
    if (!hasRelayAdmin(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_admin_required' } }));
    }
    const rateRes = enforceOperatorRateLimit(tx, actor);
    if (!rateRes.ok) return rateRes;

    // V08: reason 10..500 code points
    const reasonLen = codePointLength(input.reason.trim());
    if (reasonLen < REASON_MIN_CP || reasonLen > REASON_MAX_CP) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reason', code: 'REASON_LENGTH_OUT_OF_RANGE' }] }));
    }
    if (containsSecretPattern(input.reason)) {
      return err(securityIncidentErrors.make('SECURITY_INCIDENT_SECRET_IN_TEXT', { params: { field: 'reason' } }));
    }

    const stored = tx.repo(incidentRepo).get(input.incidentId);
    if (!stored) return err(appError('NOT_FOUND', { params: { incidentId: input.incidentId } }));
    if (stored.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, currentRevision: stored.revision } }));
    }

    const rowId = `${input.incidentId}:${padSeq(input.entrySeq)}`;
    const rowRec = tx.repo(incidentTimelineRepo).get(rowId);
    if (!rowRec) {
      return err(appError('NOT_FOUND', { params: { incidentId: input.incidentId, entrySeq: input.entrySeq } }));
    }
    // Single-redaction invariant (T10): already redacted row cannot be modified again!
    if (rowRec.data.redactedHash !== null || rowRec.data.text === null) {
      return err(appError('CONFLICT_STATE', { params: { reason: 'entry_already_redacted', redactedHash: rowRec.data.redactedHash } }));
    }

    const nowIso = clock.iso();
    const actorHash = actorHashOf(actor, options.audit);
    const redactedHash = computeRedactionHash(rowRec.data.text);

    // Hash-preserving redaction: text cleared to null, redactedHash set once, metadata preserved.
    const redactedRow: IncidentTimelineRow = {
      ...rowRec.data,
      text: null,
      redactedHash,
      redactedAt: nowIso,
      redactedBy: actorHash,
      redactedReason: input.reason.trim(),
    };
    const putRow = tx.repo(incidentTimelineRepo).put(rowId, redactedRow, { expectedRevision: rowRec.revision });
    if (!putRow.ok) return putRow;

    // Bump incident revision atomically
    const updatedIncident: IncidentRecord = {
      ...stored.data,
      revision: stored.revision + 1,
    };
    const putIncident = tx.repo(incidentRepo).put(stored.id, updatedIncident, { expectedRevision: stored.revision });
    if (!putIncident.ok) return putIncident;

    // Write F16.S01.M01 audit entry if audit service is wired
    if (options.audit) {
      const auditRes = options.audit.appendEntry(tx, {
        actorIdentifier: actorKey(actor),
        capability: 'security.incident.redact',
        resourceType: 'IncidentTimelineEntry',
        resourceId: rowId,
        outcome: 'allow',
        reason: input.reason.trim(),
      });
      if (!auditRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { cause: auditRes.error.code } }));
    }

    return ok({
      incidentId: input.incidentId,
      entrySeq: input.entrySeq,
      redactedHash,
      revision: putIncident.value.revision,
    });
  };

  const close: IncidentService['close'] = (tx, actor, input) => {
    if (!hasRelayOperatorOrAdmin(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    const rateRes = enforceOperatorRateLimit(tx, actor);
    if (!rateRes.ok) return rateRes;

    const stored = tx.repo(incidentRepo).get(input.incidentId);
    if (!stored) return err(appError('NOT_FOUND', { params: { incidentId: input.incidentId } }));
    if (stored.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, currentRevision: stored.revision } }));
    }

    const cur = stored.data;
    const nextStatus = incidentMachine.next(cur.status, 'close');
    if (!nextStatus.ok) return nextStatus;

    // detected -> closed ONLY for false_positive or duplicate
    if (cur.status === 'detected' && input.closeReason !== 'false_positive' && input.closeReason !== 'duplicate') {
      return err(appError('CONFLICT_STATE', { params: { reason: 'detected_close_requires_false_positive_or_duplicate' } }));
    }

    const postmortemRef = input.postmortemRef ?? cur.postmortemRef;

    // V04: closing SEV1 or SEV2 (except false_positive/duplicate) requires postmortemRef AND notificationDecision !== pending
    const isHighSevResolved =
      (cur.severity === 'SEV1' || cur.severity === 'SEV2') &&
      input.closeReason === 'resolved';
    if (isHighSevResolved) {
      if (!postmortemRef) {
        return err(securityIncidentErrors.make('SECURITY_INCIDENT_CLOSE_BLOCKED', { params: { reason: 'postmortem_required' } }));
      }
      if (!cur.notificationDecision || cur.notificationDecision === 'pending') {
        return err(securityIncidentErrors.make('SECURITY_INCIDENT_CLOSE_BLOCKED', { params: { reason: 'notification_decision_required' } }));
      }
    }

    // If data classes > P1 and notificationDueAt was set, require a notification decision before closing as resolved
    if (input.closeReason === 'resolved' && cur.notificationDueAt !== null && (!cur.notificationDecision || cur.notificationDecision === 'pending')) {
      return err(securityIncidentErrors.make('SECURITY_INCIDENT_CLOSE_BLOCKED', { params: { reason: 'notification_decision_required' } }));
    }

    // Pending notice deliveries require closeOverrideReason (10..500 code points)
    if (cur.noticePending > 0) {
      const override = input.closeOverrideReason?.trim() ?? '';
      const len = codePointLength(override);
      if (len < REASON_MIN_CP || len > REASON_MAX_CP) {
        return err(securityIncidentErrors.make('SECURITY_INCIDENT_CLOSE_BLOCKED', { params: { reason: 'close_override_reason_required', noticePending: cur.noticePending } }));
      }
      if (containsSecretPattern(override)) {
        return err(securityIncidentErrors.make('SECURITY_INCIDENT_SECRET_IN_TEXT', { params: { field: 'closeOverrideReason' } }));
      }
    }

    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    const actorHash = actorHashOf(actor, options.audit);
    const rowRes = appendTimelineRow(tx, cur, {
      kind: 'close',
      text: `Closed (${input.closeReason})${postmortemRef ? ` postmortem=${postmortemRef}` : ''}`,
      actorKeyHash: actorHash,
      at: nowIso,
    });
    if (!rowRes.ok) return rowRes;

    const updated: IncidentRecord = {
      ...cur,
      status: 'closed',
      closeReason: input.closeReason,
      ...(postmortemRef !== undefined ? { postmortemRef } : {}),
      ...(input.closeOverrideReason !== undefined ? { closeOverrideReason: input.closeOverrideReason.trim() } : {}),
      closedAt: nowIso,
      timelineLength: cur.timelineLength + 1,
      revision: stored.revision + 1,
    };
    const put = tx.repo(incidentRepo).put(stored.id, updated, { expectedRevision: stored.revision });
    if (!put.ok) return put;

    const detectedMs = Date.parse(cur.detectedAt);
    const durations = {
      acknowledgeMs: cur.triagedAt ? Math.max(0, Date.parse(cur.triagedAt) - detectedMs) : null,
      containMs: cur.containedAt ? Math.max(0, Date.parse(cur.containedAt) - detectedMs) : null,
      resolveMs: cur.resolvedAt ? Math.max(0, Date.parse(cur.resolvedAt) - detectedMs) : null,
    };

    options.metrics?.counter({ name: 'classrup_security_incidents_total', help: 'Security incidents.', labels: ['code', 'outcome'] }).inc({ code: cur.severity, outcome: 'closed' });

    return ok({
      data: {
        incidentId: updated.id,
        revision: put.value.revision,
        closedAt: nowIso,
      },
      closedEvent: {
        incidentId: updated.id,
        category: updated.category,
        severity: updated.severity,
        closeReason: input.closeReason,
        durations,
      },
    });
  };

  const list: IncidentService['list'] = (scope, actor, input = {}) => {
    if (!hasRelayOperatorOrAdmin(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    const limit = Math.min(input.limit ?? INCIDENT_LIST_MAX_LIMIT, INCIDENT_LIST_MAX_LIMIT);
    const where: Record<string, string> = {};
    if (input.status !== undefined) where['status'] = input.status;
    if (input.severity !== undefined) where['severity'] = input.severity;
    if (input.category !== undefined) where['category'] = input.category;

    const page = scope.repo(incidentRepo).query({
      ...(Object.keys(where).length > 0 ? { where } : {}),
      cursor: input.cursor,
      limit,
    });
    if (!page.ok) return page;
    return ok({
      items: page.value.items.map((r) => r.data),
      ...(page.value.nextCursor !== undefined ? { nextCursor: page.value.nextCursor } : {}),
    });
  };

  const get: IncidentService['get'] = (scope, actor, input) => {
    if (!hasRelayOperatorOrAdmin(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    const stored = scope.repo(incidentRepo).get(input.incidentId);
    if (!stored) return err(appError('NOT_FOUND', { params: { incidentId: input.incidentId } }));

    const timeline: IncidentTimelineRow[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = scope.repo(incidentTimelineRepo).query({
        where: { incidentId: input.incidentId },
        orderBy: 'seqKey',
        dir: 'asc',
        cursor,
        limit: 500,
      });
      if (!page.ok) return page;
      for (const row of page.value.items) {
        // Ensure redacted rows never expose text
        timeline.push(row.data.redactedHash !== null ? { ...row.data, text: null } : row.data);
      }
      if (!page.value.nextCursor) break;
      cursor = page.value.nextCursor;
    }

    return ok({
      incident: {
        ...stored.data,
        timeline,
      },
    });
  };

  const sweepSlas: IncidentService['sweepSlas'] = (tx) => {
    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    let breachesRecorded = 0;

    let cursor: string | undefined;
    for (;;) {
      const page = tx.repo(incidentRepo).query({ cursor, limit: 200 });
      if (!page.ok) return page;
      for (const stored of page.value.items) {
        let cur = stored.data;
        if (cur.status === 'closed') continue;
        const detectedMs = Date.parse(cur.detectedAt);
        const target = SLA_TARGETS_MS[cur.severity];
        const newBreaches: { stage: string; msg: string }[] = [];

        if (!cur.triagedAt && nowMs - detectedMs > target.ackMs && !cur.slaBreachesRecorded.includes('acknowledge')) {
          newBreaches.push({ stage: 'acknowledge', msg: `SLA breach: ${cur.severity} acknowledgement target exceeded` });
        }
        if (
          target.containMs !== undefined &&
          !cur.containedAt &&
          !cur.resolvedAt &&
          nowMs - detectedMs > target.containMs &&
          !cur.slaBreachesRecorded.includes('contain')
        ) {
          newBreaches.push({ stage: 'contain', msg: `SLA breach: ${cur.severity} containment target exceeded` });
        }
        if (
          cur.notificationDueAt !== null &&
          (!cur.notificationDecision || cur.notificationDecision === 'pending') &&
          nowMs - detectedMs > NOTIFICATION_DECISION_DUE_MS &&
          !cur.slaBreachesRecorded.includes('notification_decision')
        ) {
          newBreaches.push({ stage: 'notification_decision', msg: 'SLA breach: 24h breach notification decision target exceeded' });
        }

        if (newBreaches.length > 0) {
          let nextRev = stored.revision;
          for (const b of newBreaches) {
            const rowRes = appendTimelineRow(tx, cur, {
              kind: 'sla_breach',
              text: b.msg,
              actorKeyHash: 'system:sla_sweep',
              at: nowIso,
            });
            if (!rowRes.ok) break;
            cur = {
              ...cur,
              timelineLength: cur.timelineLength + 1,
              slaBreachesRecorded: [...cur.slaBreachesRecorded, b.stage],
              revision: nextRev + 1,
            };
            const put = tx.repo(incidentRepo).put(stored.id, cur, { expectedRevision: nextRev });
            if (!put.ok) return put;
            nextRev = put.value.revision;
            breachesRecorded += 1;
            options.metrics?.counter({ name: 'classrup_security_incident_sla_breach_total', help: 'SLA breaches.', labels: ['code', 'outcome'] }).inc({ code: cur.severity, outcome: b.stage });
          }
        }
      }
      if (!page.value.nextCursor) break;
      cursor = page.value.nextCursor;
    }

    return ok({ breachesRecorded });
  };

  const recordRollingEvent = (
    tx: WriteScope,
    bucketKey: string,
    windowMs: number,
    entryKey?: string,
  ): Result<readonly { readonly atMs: number; readonly key?: string }[], AppError> => {
    const nowMs = clock.now();
    const repo = tx.repo(incidentMetaRepo);
    const existing = repo.get(bucketKey);
    const next = [
      ...(existing?.data.events ?? []).filter((e) => nowMs - e.atMs <= windowMs),
      { atMs: nowMs, ...(entryKey !== undefined ? { key: entryKey } : {}) },
    ].slice(-1000);
    const put = repo.put(bucketKey, { id: bucketKey, events: next }, { expectedRevision: existing?.revision ?? 0 });
    return put.ok ? ok(next) : put;
  };

  const handleDetectionSignal: IncidentService['handleDetectionSignal'] = async (tx, tenantId, signal) => {
    const hookActor: Actor = { kind: 'system', id: 'incident-detector', roles: [] };
    const openHook = async (params: Omit<OpenIncidentInput, 'source'>) => {
      const res = await open(tx, tenantId, hookActor, { ...params, source: 'hook' });
      if (!res.ok) return res;
      return ok({
        data: {
          opened: true,
          incidentId: res.value.data.incidentId,
          overflowed: res.value.openedEvent?.category === 'detection_overflow',
        },
        ...(res.value.openedEvent ? { openedEvent: res.value.openedEvent } : {}),
      });
    };

    switch (signal.type) {
      case 'platform.relay_identity.rotated': {
        if (signal.change === 'revoked' && (signal.reason === 'compromised' || signal.reason === 'lost')) {
          return openHook({
            title: `Relay identity key revoked (${signal.reason})`,
            category: 'key_compromise',
            severity: 'SEV1',
            scope: 'relay_identity',
            affectedDataClasses: ['P1'],
          });
        }
        // Rotations recorded only if an open relay_identity incident exists
        const openRel = findOpenByCategoryScope(tx, 'key_compromise', 'relay_identity');
        if (openRel.ok && openRel.value) {
          const cur = openRel.value.data;
          const rowRes = appendTimelineRow(tx, cur, {
            kind: 'detection',
            text: `Relay identity rotated for ${signal.relayId}`,
            actorKeyHash: 'system:incident-detector',
          });
          if (rowRes.ok) {
            tx.repo(incidentRepo).put(
              openRel.value.id,
              { ...cur, timelineLength: cur.timelineLength + 1, revision: openRel.value.revision + 1 },
              { expectedRevision: openRel.value.revision },
            );
          }
        }
        return ok({ data: { opened: false } });
      }
      case 'security.key.revoked': {
        if (signal.reason !== 'compromised') return ok({ data: { opened: false } });
        if (signal.relationship === 'relay_owned' || signal.relationship === 'peer_relay') {
          return openHook({
            title: `Compromised ${signal.relationship} key revoked`,
            category: 'key_compromise',
            severity: 'SEV2',
            scope: `${signal.relationship}:${signal.keyId}`,
            relatedRefs: [signal.keyId],
          });
        }
        if (signal.relationship === 'relay_hosted') {
          const events = recordRollingEvent(tx, 'hook:hosted_key_compromise', HOUR_MS, signal.keyId);
          if (!events.ok) return events;
          if (events.value.length >= 5) {
            return openHook({
              title: 'Multiple relay-hosted user key compromises within 1 hour',
              category: 'key_compromise',
              severity: 'SEV3',
              scope: 'user_keys',
              relatedRefs: [signal.keyId],
            });
          }
        }
        return ok({ data: { opened: false } });
      }
      case 'moderation.rate.exceeded': {
        if (signal.rateClass !== 'relay.access') return ok({ data: { opened: false } });
        const events = recordRollingEvent(tx, 'hook:rate_exceeded:relay.access', TEN_MINUTES_MS, signal.prefixHash);
        if (!events.ok) return events;
        const distinctPrefixes = new Set(events.value.map((e) => e.key).filter(Boolean)).size;
        if (events.value.length >= 50 && distinctPrefixes >= 20) {
          return openHook({
            title: 'Distributed relay.access rate-limit anomaly detected',
            category: 'auth_anomaly',
            severity: 'SEV3',
            scope: 'relay.access',
          });
        }
        return ok({ data: { opened: false } });
      }
      case 'federation.record.rejected': {
        const events = recordRollingEvent(tx, `hook:fed_rejected:${signal.peerId}`, TEN_MINUTES_MS);
        if (!events.ok) return events;
        if (events.value.length >= 100) {
          return openHook({
            title: `Signature rejection spike from peer ${signal.peerId}`,
            category: 'federation_abuse',
            severity: 'SEV3',
            scope: `peer:${signal.peerId}`,
          });
        }
        return ok({ data: { opened: false } });
      }
      case 'federation.peer.suspended': {
        const scopeName = `peer:${signal.peerId}`;
        const existing = findOpenByCategoryScope(tx, 'federation_abuse', scopeName);
        if (existing.ok && existing.value) {
          const cur = existing.value.data;
          const rowRes = appendTimelineRow(tx, cur, {
            kind: 'detection',
            text: `Peer ${signal.peerId} suspended${signal.reason ? `: ${signal.reason}` : ''}`,
            actorKeyHash: 'system:incident-detector',
          });
          if (!rowRes.ok) return rowRes;
          const put = tx.repo(incidentRepo).put(
            existing.value.id,
            { ...cur, timelineLength: cur.timelineLength + 1, revision: existing.value.revision + 1 },
            { expectedRevision: existing.value.revision },
          );
          if (!put.ok) return put;
          return ok({ data: { opened: false, incidentId: cur.id } });
        }
        return openHook({
          title: `Peer ${signal.peerId} suspended`,
          category: 'federation_abuse',
          severity: 'SEV4',
          scope: scopeName,
        });
      }
      case 'identity.session.revoked': {
        const events = recordRollingEvent(tx, 'hook:session_revoked', TEN_MINUTES_MS);
        if (!events.ok) return events;
        if (events.value.length >= 100) {
          return openHook({
            title: 'Mass session revocation spike within 10 minutes',
            category: 'auth_anomaly',
            severity: 'SEV3',
            scope: 'relay_sessions',
          });
        }
        return ok({ data: { opened: false } });
      }
      case 'security.role.assigned': {
        if (signal.breakGlass === true) {
          return openHook({
            title: 'Break-glass relay admin role assigned',
            category: 'privilege_change',
            severity: 'SEV1',
            scope: 'relay_admin',
          });
        }
        if (signal.role === 'admin') {
          const events = recordRollingEvent(tx, 'hook:admin_role_changes', DAY_MS);
          if (!events.ok) return events;
          if (events.value.length >= 3) {
            return openHook({
              title: 'Three or more relay admin role changes in 24 hours',
              category: 'privilege_change',
              severity: 'SEV3',
              scope: 'relay_admin',
            });
          }
        }
        return ok({ data: { opened: false } });
      }
      case 'security.role.revoked': {
        if (signal.lastAdmin === true) {
          return openHook({
            title: 'Last relay admin role revoked',
            category: 'privilege_change',
            severity: 'SEV1',
            scope: 'relay_admin',
          });
        }
        if (signal.role === 'admin') {
          const events = recordRollingEvent(tx, 'hook:admin_role_changes', DAY_MS);
          if (!events.ok) return events;
          if (events.value.length >= 3) {
            return openHook({
              title: 'Three or more relay admin role changes in 24 hours',
              category: 'privilege_change',
              severity: 'SEV3',
              scope: 'relay_admin',
            });
          }
        }
        return ok({ data: { opened: false } });
      }
    }
  };

  return {
    open,
    triage,
    annotate,
    contain,
    resolve,
    notify,
    redactEntry,
    close,
    list,
    get,
    sweepSlas,
    handleDetectionSignal,
  };
}
