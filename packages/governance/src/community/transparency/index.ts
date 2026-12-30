// F18.S02.M02 Transparency reports (PS-148): deterministic counter aggregation, k >= 10 small-cell
// & complementary & cross-version suppression, two-operator compiler/reviewer countersigning,
// conflict detection, and relay-side counter snapshots.
import {
  appError,
  boundedString,
  defineCommand,
  defineQuery,
  err,
  ok,
  sha256Hex,
  z,
  type AppError,
  type CommandContext,
  type ReadScope,
  type Result,
} from '@classrup/kernel';
import { collectAll } from '../../policy/goods/index.ts';
import {
  DAY_MS,
  DRAFT_TTL_MS,
  HOUR_MS,
  MAX_COUNTER_COUNT,
  MAX_LEGAL_INCREMENT,
  MAX_LEGAL_REQUESTS_PER_DAY,
  MAX_RELAY_UPLOADS_PER_DAY,
  MAX_REPORT_BYTES,
  MAX_SNAPSHOT_BYTES,
  TRANSPARENCY_COUNTS_TYPE,
  TRANSPARENCY_DRAFT_TYPE,
  TRANSPARENCY_MODULE,
  TRANSPARENCY_RELAY_RECEIPT_SCHEMA,
  TRANSPARENCY_REPORT_TYPE,
  TRANSPARENCY_UI_STRINGS,
  computeReportContentCid,
  isValidMetricDimension,
  legalRequestOutcomeSchema,
  legalRequestTypeSchema,
  looseEnvelopeSchema,
  operatorDidSchema,
  parsePeriodKey,
  periodKeySchema,
  periodsOverlap,
  relayIdSchema,
  reportBodySchema,
  reportMachine,
  transparencyCountsPayloadSchema,
  transparencyCounterRepo,
  transparencyCheckpointRepo,
  transparencyDraftPayloadSchema,
  transparencyError,
  transparencyPublished,
  transparencyRelayLogRepo,
  transparencyReportPayloadSchema,
  transparencyReportRepo,
  transparencySnapshotRepo,
  utf8PayloadLength,
  uuid,
  type CounterEntry,
  type ParsedPeriod,
  type PeriodGranularity,
  type SnapshotCoverage,
  type TransparencyRelayReceipt,
  type TransparencyReport,
  type TransparencyReportBody,
  type TransparencyReportData,
} from './model.ts';
import type { TransparencyOptions } from './ports.ts';
import { computeSuppressedTables, verifySuppressedTables } from './suppression.ts';

export * from './model.ts';
export * from './suppression.ts';
export * from './ports.ts';

const PROVENANCE = z.strictObject({
  originRelay: z.string().max(200).optional(),
  receivedAt: z.string().min(1).max(64),
});

const nowIso = (ctx: { readonly clock: { now(): number } }): string => new Date(ctx.clock.now()).toISOString();

function toReport(id: string, revision: number, data: TransparencyReportData): TransparencyReport {
  return { id, revision, ...data };
}

function checkAndRecordRelayRate(
  ctx: CommandContext,
  bucketId: string,
  windowMs: number,
  maxCount: number,
): Result<void, AppError> {
  const repo = ctx.tx.repo(transparencyRelayLogRepo);
  const rec = repo.get(bucketId);
  const nowMs = ctx.clock.now();
  const recent = (rec?.data.timestamps ?? []).filter((t) => Date.parse(t) > nowMs - windowMs);
  if (recent.length >= maxCount) {
    return err(appError('RATE_LIMITED', { retryAfterMs: Math.max(1, Date.parse(recent[0]!) + windowMs - nowMs) }));
  }
  const saved = repo.put(bucketId, { timestamps: [...recent, new Date(nowMs).toISOString()] }, { expectedRevision: rec?.revision ?? 0 });
  return saved.ok ? ok(undefined) : saved;
}

/** Checks V10: one period granularity per relay, and no overlap with any other published period. */
function checkGranularityAndOverlap(
  tx: ReadScope,
  relayId: string,
  parsed: ParsedPeriod,
): Result<void, AppError> {
  const published = collectAll(tx.repo(transparencyReportRepo), { relay: relayId }).filter(
    (r) => r.data.status === 'published' || r.data.status === 'superseded',
  );
  for (const r of published) {
    if (r.data.granularity !== parsed.granularity) {
      return err(transparencyError('GOVERNANCE_TRANSPARENCY_PERIOD_INVALID', { reason: 'granularity_mismatch' }));
    }
    if (r.data.periodKey !== parsed.periodKey) {
      const other = parsePeriodKey(r.data.periodKey);
      if (other && periodsOverlap(parsed, other)) {
        return err(transparencyError('GOVERNANCE_TRANSPARENCY_PERIOD_INVALID', { reason: 'period_overlap' }));
      }
    }
  }
  return ok(undefined);
}

/** Computes coverage from relay hourly processing checkpoints (never operator input). */
function computeCoverageFromCheckpoints(
  tx: ReadScope,
  relayId: string,
  parsed: ParsedPeriod,
): SnapshotCoverage {
  const checkpoints = collectAll(tx.repo(transparencyCheckpointRepo), { relay: relayId });
  const coveredHours = new Set<number>();
  for (const cp of checkpoints) {
    const ms = Date.parse(cp.data.hourBucket);
    if (ms >= parsed.startMs && ms < parsed.endMs) {
      coveredHours.add(Math.floor((ms - parsed.startMs) / HOUR_MS));
    }
  }

  const gaps: { from: string; to: string }[] = [];
  let gapStart: number | undefined;
  for (let h = 0; h < parsed.periodHours; h++) {
    if (!coveredHours.has(h)) {
      if (gapStart === undefined) gapStart = h;
    } else if (gapStart !== undefined) {
      gaps.push({
        from: new Date(parsed.startMs + gapStart * HOUR_MS).toISOString(),
        to: new Date(parsed.startMs + h * HOUR_MS).toISOString(),
      });
      gapStart = undefined;
    }
  }
  if (gapStart !== undefined) {
    gaps.push({
      from: new Date(parsed.startMs + gapStart * HOUR_MS).toISOString(),
      to: new Date(parsed.startMs + parsed.periodHours * HOUR_MS).toISOString(),
    });
  }

  const processedHours = coveredHours.size;
  const coveragePercent = Math.min(100, Math.max(0, Math.floor((100 * processedHours) / parsed.periodHours)));
  return {
    processedHours,
    periodHours: parsed.periodHours,
    coveragePercent,
    gaps,
  };
}

/** Discards stale computed/awaiting_review drafts older than 14 days. */
export function discardExpiredTransparencyDrafts(ctx: CommandContext): number {
  const repo = ctx.tx.repo(transparencyReportRepo);
  const nowMs = ctx.clock.now();
  const now = new Date(nowMs).toISOString();
  let discarded = 0;
  for (const r of collectAll(repo)) {
    if (r.data.status !== 'computed' && r.data.status !== 'awaiting_review') continue;
    if (Date.parse(r.data.createdAt) + DRAFT_TTL_MS <= nowMs) {
      const next = reportMachine.next(r.data.status, 'discard');
      if (next.ok && repo.put(r.id, { ...r.data, status: next.value, updatedAt: now }, { expectedRevision: r.revision }).ok) {
        discarded += 1;
      }
    }
  }
  return discarded;
}

export function transparencyDefinitions(options: TransparencyOptions) {
  const principalOf = (ctx: { readonly actor: { readonly kind: string } }): Result<string, AppError> => {
    const p = options.localPrincipalId();
    return ctx.actor.kind === 'user' && p !== undefined ? ok(p) : err(appError('FORBIDDEN'));
  };

  const getOperatorKeys = async (relayId: string): Promise<readonly string[]> => {
    return options.relayOperatorKeys(relayId);
  };

  /** Verifies a two-signature transparency_report/v1 envelope (V05, V06, V10, V11, V13, V15). */
  async function verifyTwoSignatureReportEnvelope(
    tx: ReadScope,
    envelope: { readonly cid: string; readonly type: string; readonly [k: string]: unknown },
  ): Promise<
    Result<
      {
        readonly reportCid: string;
        readonly payload: ReturnType<typeof transparencyReportPayloadSchema.parse>;
        readonly draftCid: string;
        readonly draftPayload: ReturnType<typeof transparencyDraftPayloadSchema.parse>;
        readonly body: TransparencyReportBody;
        readonly parsedPeriod: ParsedPeriod;
      },
      AppError
    >
  > {
    let size: number;
    try {
      size = utf8PayloadLength(envelope);
    } catch {
      return err(appError('VALIDATION_FAILED'));
    }
    if (size > MAX_REPORT_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));

    if (envelope.type !== TRANSPARENCY_REPORT_TYPE) {
      return err(
        envelope.type.startsWith('classrup.governance.transparency_report/')
          ? appError('UNSUPPORTED_SCHEMA_VERSION')
          : appError('VALIDATION_FAILED'),
      );
    }

    let verifiedReport;
    try {
      verifiedReport = await options.verifyStatement(structuredClone(envelope));
    } catch {
      return err(appError('VALIDATION_FAILED'));
    }
    if (verifiedReport.type !== TRANSPARENCY_REPORT_TYPE || verifiedReport.cid !== envelope.cid) {
      return err(appError('VALIDATION_FAILED'));
    }
    const parsedOuter = transparencyReportPayloadSchema.safeParse(verifiedReport.payload);
    if (!parsedOuter.success) return err(appError('VALIDATION_FAILED'));
    const reportPayload = parsedOuter.data;
    if (reportPayload.reviewerId !== verifiedReport.author) {
      return err(transparencyError('GOVERNANCE_TRANSPARENCY_SELF_REVIEW'));
    }

    // Verify embedded compiler-signed draft.
    let verifiedDraft;
    try {
      verifiedDraft = await options.verifyStatement(structuredClone(reportPayload.draftEnvelope));
    } catch {
      return err(transparencyError('GOVERNANCE_TRANSPARENCY_SELF_REVIEW'));
    }
    if (verifiedDraft.type !== TRANSPARENCY_DRAFT_TYPE || verifiedDraft.cid !== reportPayload.draftEnvelope.cid) {
      return err(appError('VALIDATION_FAILED'));
    }
    const parsedDraft = transparencyDraftPayloadSchema.safeParse(verifiedDraft.payload);
    if (!parsedDraft.success) return err(appError('VALIDATION_FAILED'));
    const draftPayload = parsedDraft.data;

    // Compiler and reviewer must both match their signatures and be distinct operator keys of the relay (V06, V13).
    if (
      draftPayload.compilerId !== verifiedDraft.author ||
      draftPayload.compilerId !== reportPayload.compilerId ||
      draftPayload.reviewerId !== reportPayload.reviewerId ||
      draftPayload.compilerId === reportPayload.reviewerId ||
      draftPayload.relayId !== reportPayload.relayId ||
      draftPayload.periodKey !== reportPayload.periodKey ||
      draftPayload.version !== reportPayload.version ||
      draftPayload.reportId !== reportPayload.reportId ||
      draftPayload.contentCid !== reportPayload.contentCid
    ) {
      return err(transparencyError('GOVERNANCE_TRANSPARENCY_SELF_REVIEW'));
    }

    const operatorKeys = await getOperatorKeys(reportPayload.relayId);
    if (!operatorKeys.includes(draftPayload.compilerId) || !operatorKeys.includes(reportPayload.reviewerId)) {
      return err(transparencyError('GOVERNANCE_TRANSPARENCY_SELF_REVIEW'));
    }

    // Verify contentCid equals deterministic hash of reportBody.
    const computedCid = await computeReportContentCid(draftPayload.reportBody);
    if (computedCid !== reportPayload.contentCid) {
      return err(appError('VALIDATION_FAILED'));
    }

    // Verify period & granularity (V01, V10).
    const parsedPeriod = parsePeriodKey(reportPayload.periodKey);
    if (!parsedPeriod || parsedPeriod.granularity !== draftPayload.reportBody.granularity) {
      return err(transparencyError('GOVERNANCE_TRANSPARENCY_PERIOD_INVALID'));
    }
    const granOk = checkGranularityAndOverlap(tx, reportPayload.relayId, parsedPeriod);
    if (!granOk.ok) return granOk;

    // Verify suppression invariants (V05, V11), including cross-version differencing against superseded report if present.
    let priorTables;
    let priorCounters;
    if (draftPayload.reportBody.supersedes) {
      const priorRep = tx.repo(transparencyReportRepo).get(draftPayload.reportBody.supersedes)?.data;
      if (priorRep) {
        priorTables = priorRep.tables;
        priorCounters = collectAll(tx.repo(transparencySnapshotRepo), { cid: priorRep.snapshotCid })[0]?.data.payload.counters;
      }
    }
    const supOk = verifySuppressedTables(
      draftPayload.reportBody.tables,
      draftPayload.reportBody.totalsVisible,
      priorTables || priorCounters ? { ...(priorTables ? { priorTables } : {}), ...(priorCounters ? { priorCounters } : {}) } : undefined,
    );
    if (!supOk.ok) return supOk;

    return ok({
      reportCid: verifiedReport.cid,
      payload: reportPayload,
      draftCid: verifiedDraft.cid,
      draftPayload,
      body: draftPayload.reportBody,
      parsedPeriod,
    });
  }

  /** Stores a verified published report in the repo, handling supersession and V14 conflict detection. */
  function storeVerifiedPublishedReport(
    ctx: CommandContext,
    verified: {
      readonly reportCid: string;
      readonly payload: ReturnType<typeof transparencyReportPayloadSchema.parse>;
      readonly draftCid: string;
      readonly draftPayload: ReturnType<typeof transparencyDraftPayloadSchema.parse>;
      readonly body: TransparencyReportBody;
    },
    envelope: { readonly cid: string; readonly type: string; readonly [k: string]: unknown },
    relayReceipt?: TransparencyRelayReceipt,
    emitEvent = true,
  ): Result<{ readonly reportId: string; readonly status: 'published' | 'conflicted'; readonly conflicted: boolean }, AppError> {
    const rRepo = ctx.tx.repo(transparencyReportRepo);
    const samePeriod = collectAll(rRepo, {
      relayPeriod: `${verified.payload.relayId}|${verified.payload.periodKey}`,
    });
    const now = nowIso(ctx);

    // Idempotent replay of exact same statementCid.
    const sameCid = samePeriod.find((r) => r.data.statementCid === verified.reportCid);
    if (sameCid) {
      return ok({
        reportId: sameCid.id,
        status: sameCid.data.status === 'conflicted' ? 'conflicted' : 'published',
        conflicted: sameCid.data.status === 'conflicted',
      });
    }

    // V14: two different verified reports for the same (relayId, periodKey, version) -> mark both conflicted!
    const sameVersion = samePeriod.filter(
      (r) =>
        r.data.version === verified.payload.version &&
        (r.data.status === 'published' || r.data.status === 'superseded' || r.data.status === 'conflicted') &&
        r.data.statementCid !== undefined &&
        r.data.statementCid !== verified.reportCid,
    );

    if (sameVersion.length > 0) {
      const conflictCids = new Set<string>([verified.reportCid]);
      for (const existing of sameVersion) {
        if (existing.data.statementCid) conflictCids.add(existing.data.statementCid);
        for (const c of existing.data.conflictCids ?? []) conflictCids.add(c);
      }
      const conflictList = [...conflictCids];
      for (const existing of sameVersion) {
        const up = rRepo.put(
          existing.id,
          { ...existing.data, status: 'conflicted', conflictCids: conflictList, updatedAt: now },
          { expectedRevision: existing.revision },
        );
        if (!up.ok) return up;
      }

      const id = rRepo.get(verified.payload.reportId) ? ctx.ids.next() : verified.payload.reportId;
      const saved = rRepo.put(
        id,
        {
          tenantId: ctx.tenantId,
          relayId: verified.payload.relayId,
          compilerId: verified.payload.compilerId,
          reviewerId: verified.payload.reviewerId,
          periodKey: verified.payload.periodKey,
          granularity: verified.body.granularity,
          periodStart: verified.body.periodStart,
          periodEnd: verified.body.periodEnd,
          version: verified.payload.version,
          scope: verified.body.scope,
          snapshotCid: verified.body.snapshotCid,
          coveragePercent: verified.body.coveragePercent,
          tables: verified.body.tables,
          suppressedCellCount: verified.body.suppressedCellCount,
          totalsVisible: verified.body.totalsVisible,
          contentCid: verified.payload.contentCid,
          draftCid: verified.draftCid,
          draftEnvelope: verified.payload.draftEnvelope,
          ...(verified.body.supersedes ? { supersedes: verified.body.supersedes } : {}),
          ...(verified.body.correctionNote ? { correctionNote: verified.body.correctionNote } : {}),
          status: 'conflicted',
          publishedAt: verified.payload.publishedAt,
          statementCid: verified.reportCid,
          reportEnvelope: envelope,
          ...(relayReceipt ? { relayReceipt } : {}),
          conflictCids: conflictList,
          createdAt: now,
          updatedAt: now,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;
      return ok({ reportId: id, status: 'conflicted', conflicted: true });
    }

    // Supersede any lower published version of the same (relayId, periodKey).
    for (const prior of samePeriod) {
      if (prior.data.status === 'published' && prior.data.version < verified.payload.version) {
        const sNext = reportMachine.next('published', 'supersede');
        if (sNext.ok) {
          const up = rRepo.put(prior.id, { ...prior.data, status: sNext.value, updatedAt: now }, { expectedRevision: prior.revision });
          if (!up.ok) return up;
        }
      }
    }

    const existingRec = rRepo.get(verified.payload.reportId);
    const data: TransparencyReportData = {
      tenantId: ctx.tenantId,
      relayId: verified.payload.relayId,
      compilerId: verified.payload.compilerId,
      reviewerId: verified.payload.reviewerId,
      periodKey: verified.payload.periodKey,
      granularity: verified.body.granularity,
      periodStart: verified.body.periodStart,
      periodEnd: verified.body.periodEnd,
      version: verified.payload.version,
      scope: verified.body.scope,
      snapshotCid: verified.body.snapshotCid,
      coveragePercent: verified.body.coveragePercent,
      tables: verified.body.tables,
      suppressedCellCount: verified.body.suppressedCellCount,
      totalsVisible: verified.body.totalsVisible,
      contentCid: verified.payload.contentCid,
      draftCid: verified.draftCid,
      draftEnvelope: verified.payload.draftEnvelope,
      ...(verified.body.supersedes ? { supersedes: verified.body.supersedes } : {}),
      ...(verified.body.correctionNote ? { correctionNote: verified.body.correctionNote } : {}),
      status: 'published',
      publishedAt: verified.payload.publishedAt,
      statementCid: verified.reportCid,
      reportEnvelope: envelope,
      ...(relayReceipt ? { relayReceipt } : {}),
      createdAt: existingRec?.data.createdAt ?? now,
      updatedAt: now,
    };
    const saved = rRepo.put(verified.payload.reportId, data, { expectedRevision: existingRec?.revision ?? 0 });
    if (!saved.ok) return saved;

    if (emitEvent) {
      ctx.emit(transparencyPublished, {
        aggregate: { type: 'transparency_report', id: verified.payload.reportId },
        revision: saved.value.revision,
        payload: {
          reportId: verified.payload.reportId,
          relayId: verified.payload.relayId,
          periodKey: verified.payload.periodKey,
          version: verified.payload.version,
          contentCid: verified.payload.contentCid,
          statementCid: verified.reportCid,
          compilerId: verified.payload.compilerId,
          reviewerId: verified.payload.reviewerId,
          ...(verified.body.supersedes ? { supersedes: verified.body.supersedes } : {}),
        },
      });
      ctx.log.info('transparency.published', {
        reportId: verified.payload.reportId,
        periodKey: verified.payload.periodKey,
        version: verified.payload.version,
        correlationId: ctx.correlationId,
      });
    }

    return ok({ reportId: verified.payload.reportId, status: 'published', conflicted: false });
  }

  // ==================== COMMANDS (8) ====================

  const recordLegalRequest = defineCommand({
    name: 'governance.transparency.record_legal_request',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.record',
    idempotent: true,
    surface: 'relay',
    input: z.strictObject({
      periodKey: z.string().min(1).max(32),
      type: legalRequestTypeSchema,
      outcome: legalRequestOutcomeSchema,
      count: z.int().min(1).max(MAX_LEGAL_INCREMENT).default(1),
    }),
    async handler(ctx, input) {
      const relayId = options.relayId?.() ?? 'relay:local';
      const operatorKeys = await getOperatorKeys(relayId);
      if (ctx.actor.kind === 'anonymous' || (ctx.actor.kind !== 'system' && !operatorKeys.includes(ctx.actor.id))) {
        return err(appError('FORBIDDEN'));
      }

      const parsed = parsePeriodKey(input.periodKey);
      if (!parsed) {
        return err(transparencyError('GOVERNANCE_TRANSPARENCY_PERIOD_INVALID'));
      }
      const granOk = checkGranularityAndOverlap(ctx.tx, relayId, parsed);
      if (!granOk.ok) return granOk;

      // Frozen or already published period cannot accept regular legal request increments.
      const hasPublished = collectAll(ctx.tx.repo(transparencyReportRepo), {
        relayPeriod: `${relayId}|${input.periodKey}`,
      }).some((r) => r.data.status === 'published' || r.data.status === 'superseded');
      if (hasPublished || ctx.clock.now() >= parsed.frozenAtMs) {
        return err(appError('CONFLICT_STATE'));
      }

      // Rate limit: 100 requests per day per operator key.
      const rate = checkAndRecordRelayRate(
        ctx,
        `legal_req:${ctx.actor.id}`,
        DAY_MS,
        MAX_LEGAL_REQUESTS_PER_DAY,
      );
      if (!rate.ok) return rate;

      const dimension = `${input.type}:${input.outcome}`;
      const cRepo = ctx.tx.repo(transparencyCounterRepo);
      const key = `${relayId}|${input.periodKey}|legal_requests|${dimension}`;
      const existing = collectAll(cRepo, { key })[0];
      const nextCount = Math.min(MAX_COUNTER_COUNT, (existing?.data.count ?? 0) + input.count);
      const saved = cRepo.put(
        existing?.id ?? key,
        {
          tenantId: ctx.tenantId,
          relayId,
          periodKey: input.periodKey,
          metric: 'legal_requests',
          dimension,
          count: nextCount,
          lastEventIds: existing?.data.lastEventIds ?? [],
          updatedAt: nowIso(ctx),
        },
        { expectedRevision: existing?.revision ?? 0 },
      );
      if (!saved.ok) return saved;
      return ok({
        periodKey: input.periodKey,
        metric: 'legal_requests' as const,
        dimension,
        count: nextCount,
      });
    },
  });

  const importSnapshot = defineCommand({
    name: 'governance.transparency.import_snapshot',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.compile',
    idempotent: true,
    input: z.strictObject({
      sealedSnapshot: z.unknown(),
    }),
    async handler(ctx, input) {
      const who = principalOf(ctx);
      if (!who.ok) return who;
      const operatorId = who.value;

      let rawSize: number;
      try {
        rawSize = utf8PayloadLength(input.sealedSnapshot);
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      if (rawSize > MAX_SNAPSHOT_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));

      let unsealed: unknown = input.sealedSnapshot;
      if (options.unsealSnapshot) {
        try {
          unsealed = await options.unsealSnapshot(input.sealedSnapshot, operatorId);
        } catch {
          return err(appError('FORBIDDEN'));
        }
      }
      const envParsed = looseEnvelopeSchema.safeParse(unsealed);
      if (!envParsed.success) return err(appError('VALIDATION_FAILED'));
      const envelope = envParsed.data;

      if (envelope.type !== TRANSPARENCY_COUNTS_TYPE) {
        return err(
          envelope.type.startsWith('classrup.governance.transparency_counts/')
            ? appError('UNSUPPORTED_SCHEMA_VERSION')
            : appError('VALIDATION_FAILED'),
        );
      }

      let verified;
      try {
        verified = await options.verifyStatement(structuredClone(envelope));
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      if (verified.type !== TRANSPARENCY_COUNTS_TYPE || verified.cid !== envelope.cid) {
        return err(appError('VALIDATION_FAILED'));
      }

      const payloadParsed = transparencyCountsPayloadSchema.safeParse(verified.payload);
      if (!payloadParsed.success) return err(appError('VALIDATION_FAILED'));
      const payload = payloadParsed.data;

      // V12: verify snapshot signer is the relay's current or rotation-overlap signing key.
      if (options.relaySigningKeys) {
        const relayKeys = await options.relaySigningKeys(payload.relayId);
        if (!relayKeys.includes(verified.author)) {
          return err(appError('VALIDATION_FAILED'));
        }
      }

      // Local operator must belong to relay's verified operator list.
      const operatorKeys = await getOperatorKeys(payload.relayId);
      if (!operatorKeys.includes(operatorId)) {
        return err(appError('FORBIDDEN'));
      }

      // Validate period bounds, closed vocabularies, and coverage calculation.
      const parsedPeriod = parsePeriodKey(payload.periodKey);
      if (!parsedPeriod || payload.periodStart !== parsedPeriod.periodStart || payload.periodEnd !== parsedPeriod.periodEnd) {
        return err(appError('VALIDATION_FAILED'));
      }
      for (const c of payload.counters) {
        if (!isValidMetricDimension(c.metric, c.dimension)) {
          return err(appError('VALIDATION_FAILED'));
        }
      }
      const expectedCov = Math.min(100, Math.max(0, Math.floor((100 * payload.coverage.processedHours) / payload.coverage.periodHours)));
      if (payload.coverage.periodHours !== parsedPeriod.periodHours || payload.coverage.coveragePercent !== expectedCov) {
        return err(appError('VALIDATION_FAILED'));
      }

      const sRepo = ctx.tx.repo(transparencySnapshotRepo);
      const existing = collectAll(sRepo, { cid: verified.cid })[0];
      if (!existing) {
        const saved = sRepo.put(
          ctx.ids.next(),
          {
            snapshotCid: verified.cid,
            relayId: payload.relayId,
            periodKey: payload.periodKey,
            payload,
            envelope,
            importedAt: nowIso(ctx),
          },
          { expectedRevision: 0 },
        );
        if (!saved.ok) return saved;
      }

      return ok({
        snapshotCid: verified.cid,
        relayId: payload.relayId,
        periodKey: payload.periodKey,
        coveragePercent: payload.coverage.coveragePercent,
        frozen: payload.frozen,
      });
    },
  });

  const compute = defineCommand({
    name: 'governance.transparency.compute',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.compile',
    idempotent: true,
    input: z.strictObject({
      periodKey: z.string().min(1).max(32),
      snapshotCid: z.string().min(1).max(200),
      correctionOf: uuid().optional(),
      correctionNote: boundedString({ min: 10, max: 500 }).optional(),
    }),
    async handler(ctx, input) {
      const who = principalOf(ctx);
      if (!who.ok) return who;
      const compilerId = who.value;

      discardExpiredTransparencyDrafts(ctx);

      const parsedPeriod = parsePeriodKey(input.periodKey);
      if (!parsedPeriod) {
        return err(transparencyError('GOVERNANCE_TRANSPARENCY_PERIOD_INVALID'));
      }

      const snapRec = collectAll(ctx.tx.repo(transparencySnapshotRepo), { cid: input.snapshotCid })[0];
      if (!snapRec) return err(appError('NOT_FOUND'));
      const snap = snapRec.data.payload;

      const operatorKeys = await getOperatorKeys(snap.relayId);
      if (!operatorKeys.includes(compilerId)) return err(appError('FORBIDDEN'));

      // V01 + V12: snapshot must match periodKey and be frozen, and period must have ended.
      if (snap.periodKey !== input.periodKey || !snap.frozen) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (ctx.clock.now() < parsedPeriod.endMs) {
        return err(transparencyError('GOVERNANCE_TRANSPARENCY_PERIOD_INVALID', { reason: 'period_not_ended' }));
      }

      // V10: granularity and overlap check.
      const granOk = checkGranularityAndOverlap(ctx.tx, snap.relayId, parsedPeriod);
      if (!granOk.ok) return granOk;

      const rRepo = ctx.tx.repo(transparencyReportRepo);
      const samePeriod = collectAll(rRepo, { relayPeriod: `${snap.relayId}|${input.periodKey}` });
      const currentPublished = samePeriod.find((r) => r.data.status === 'published');

      let version = 1;
      let priorTables;
      let priorCounters: readonly CounterEntry[] | undefined;

      if (input.correctionOf !== undefined) {
        if (!input.correctionNote) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'correctionNote', code: 'REQUIRED' }] }));
        }
        const target = rRepo.get(input.correctionOf);
        if (!target || target.data.relayId !== snap.relayId || target.data.periodKey !== input.periodKey) {
          return err(appError('NOT_FOUND'));
        }
        if (target.data.status !== 'published') {
          return err(appError('CONFLICT_STATE'));
        }
        version = target.data.version + 1;
        priorTables = target.data.tables;
        priorCounters = collectAll(ctx.tx.repo(transparencySnapshotRepo), { cid: target.data.snapshotCid })[0]?.data.payload.counters;
      } else if (currentPublished) {
        // V08: at most 1 published version per (relayId, periodKey) unless superseding with correctionNote.
        return err(appError('CONFLICT_STATE'));
      }

      const suppressed = computeSuppressedTables(
        snap.counters,
        priorTables || priorCounters
          ? { ...(priorTables ? { priorTables } : {}), ...(priorCounters ? { priorCounters } : {}) }
          : undefined,
      );
      if (!suppressed.ok) return suppressed;

      const verifiedSup = verifySuppressedTables(
        suppressed.value.tables,
        suppressed.value.totalsVisible,
        priorTables || priorCounters
          ? { ...(priorTables ? { priorTables } : {}), ...(priorCounters ? { priorCounters } : {}) }
          : undefined,
      );
      if (!verifiedSup.ok) return verifiedSup;

      const scope = options.scopeKey?.(snap.relayId) ?? TRANSPARENCY_UI_STRINGS.defaultScopeKey;
      const body: TransparencyReportBody = {
        relayId: snap.relayId,
        periodKey: input.periodKey,
        granularity: parsedPeriod.granularity,
        periodStart: parsedPeriod.periodStart,
        periodEnd: parsedPeriod.periodEnd,
        version,
        scope,
        snapshotCid: input.snapshotCid,
        coveragePercent: snap.coverage.coveragePercent,
        tables: suppressed.value.tables,
        suppressedCellCount: suppressed.value.suppressedCellCount,
        totalsVisible: suppressed.value.totalsVisible,
        ...(input.correctionOf ? { supersedes: input.correctionOf } : {}),
        ...(input.correctionNote ? { correctionNote: input.correctionNote } : {}),
      };

      const bodyParsed = reportBodySchema.safeParse(body);
      if (!bodyParsed.success) return err(appError('VALIDATION_FAILED'));
      if (utf8PayloadLength(body) > MAX_REPORT_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));

      const contentCid = await computeReportContentCid(body);
      const reportId = ctx.ids.next();
      const now = nowIso(ctx);

      const saved = rRepo.put(
        reportId,
        {
          tenantId: ctx.tenantId,
          relayId: snap.relayId,
          compilerId,
          periodKey: input.periodKey,
          granularity: parsedPeriod.granularity,
          periodStart: parsedPeriod.periodStart,
          periodEnd: parsedPeriod.periodEnd,
          version,
          scope,
          snapshotCid: input.snapshotCid,
          coveragePercent: snap.coverage.coveragePercent,
          tables: suppressed.value.tables,
          suppressedCellCount: suppressed.value.suppressedCellCount,
          totalsVisible: suppressed.value.totalsVisible,
          contentCid,
          ...(input.correctionOf ? { supersedes: input.correctionOf } : {}),
          ...(input.correctionNote ? { correctionNote: input.correctionNote } : {}),
          status: 'computed',
          createdAt: now,
          updatedAt: now,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      return ok({
        reportId,
        version,
        contentCid,
        suppressedCellCount: suppressed.value.suppressedCellCount,
        totalsVisible: suppressed.value.totalsVisible,
        coveragePercent: snap.coverage.coveragePercent,
      });
    },
  });

  const requestReview = defineCommand({
    name: 'governance.transparency.request_review',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.compile',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      reportId: uuid(),
      expectedRevision: z.int().min(1),
      reviewerId: operatorDidSchema,
    }),
    async handler(ctx, input) {
      const who = principalOf(ctx);
      if (!who.ok) return who;
      const compilerId = who.value;

      discardExpiredTransparencyDrafts(ctx);

      const rRepo = ctx.tx.repo(transparencyReportRepo);
      const rec = rRepo.get(input.reportId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.compilerId !== compilerId) return err(appError('FORBIDDEN'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.status !== 'computed') return err(appError('CONFLICT_STATE'));

      // V06: reviewer key differs from compiler key and both are operator keys of the relay.
      const operatorKeys = await getOperatorKeys(rec.data.relayId);
      if (
        input.reviewerId === compilerId ||
        !operatorKeys.includes(compilerId) ||
        !operatorKeys.includes(input.reviewerId)
      ) {
        return err(transparencyError('GOVERNANCE_TRANSPARENCY_SELF_REVIEW'));
      }

      const reportBody: TransparencyReportBody = {
        relayId: rec.data.relayId,
        periodKey: rec.data.periodKey,
        granularity: rec.data.granularity,
        periodStart: rec.data.periodStart,
        periodEnd: rec.data.periodEnd,
        version: rec.data.version,
        scope: rec.data.scope,
        snapshotCid: rec.data.snapshotCid,
        coveragePercent: rec.data.coveragePercent,
        tables: rec.data.tables,
        suppressedCellCount: rec.data.suppressedCellCount,
        totalsVisible: rec.data.totalsVisible,
        ...(rec.data.supersedes ? { supersedes: rec.data.supersedes } : {}),
        ...(rec.data.correctionNote ? { correctionNote: rec.data.correctionNote } : {}),
      };
      const draftPayload = {
        reportId: rec.id,
        relayId: rec.data.relayId,
        periodKey: rec.data.periodKey,
        version: rec.data.version,
        compilerId,
        reviewerId: input.reviewerId,
        reportBody,
        contentCid: rec.data.contentCid,
        snapshotCid: rec.data.snapshotCid,
      };

      let draftEnvelope;
      try {
        draftEnvelope = structuredClone(
          await options.signStatement(TRANSPARENCY_DRAFT_TYPE, draftPayload, rec.data.version, null),
        );
        const verified = await options.verifyStatement(draftEnvelope);
        if (verified.author !== compilerId || verified.type !== TRANSPARENCY_DRAFT_TYPE || verified.cid !== draftEnvelope.cid) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }

      const next = reportMachine.next('computed', 'request_review');
      if (!next.ok) return err(appError('CONFLICT_STATE'));

      const saved = rRepo.put(
        rec.id,
        {
          ...rec.data,
          reviewerId: input.reviewerId,
          draftCid: draftEnvelope.cid,
          draftEnvelope,
          status: next.value,
          updatedAt: nowIso(ctx),
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      ctx.tx.sync.enqueue(input.reviewerId, draftEnvelope);
      return ok({
        reportId: rec.id,
        draftCid: draftEnvelope.cid,
        status: 'awaiting_review' as const,
        syncState: 'prepared' as const,
      });
    },
  });

  const publish = defineCommand({
    name: 'governance.transparency.publish',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.review',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      reportId: uuid(),
      draftCid: z.string().min(1).max(200),
      contentCid: z.string().min(1).max(200),
      recomputed: z.boolean(),
      relayIds: z.array(relayIdSchema).max(20),
    }),
    async handler(ctx, input) {
      const who = principalOf(ctx);
      if (!who.ok) return who;
      const reviewerId = who.value;

      discardExpiredTransparencyDrafts(ctx);

      const rRepo = ctx.tx.repo(transparencyReportRepo);
      const rec = rRepo.get(input.reportId);
      if (!rec) return err(appError('NOT_FOUND'));

      // V06: reviewer key differs from compiler key and both are operator keys of the relay.
      const operatorKeys = await getOperatorKeys(rec.data.relayId);
      if (
        reviewerId === rec.data.compilerId ||
        !operatorKeys.includes(rec.data.compilerId) ||
        !operatorKeys.includes(reviewerId)
      ) {
        return err(transparencyError('GOVERNANCE_TRANSPARENCY_SELF_REVIEW'));
      }

      // V07: must be awaiting_review with matching draftCid and contentCid and compiler-signed draftEnvelope.
      if (
        rec.data.status !== 'awaiting_review' ||
        rec.data.draftCid !== input.draftCid ||
        rec.data.contentCid !== input.contentCid ||
        !rec.data.draftEnvelope
      ) {
        return err(appError('CONFLICT_STATE'));
      }

      // Verify period & granularity (V10).
      const parsedPeriod = parsePeriodKey(rec.data.periodKey);
      if (!parsedPeriod) return err(transparencyError('GOVERNANCE_TRANSPARENCY_PERIOD_INVALID'));
      const granOk = checkGranularityAndOverlap(ctx.tx, rec.data.relayId, parsedPeriod);
      if (!granOk.ok) return granOk;

      // Re-verify suppression invariants (V05, V11).
      let priorTables;
      let priorCounters;
      if (rec.data.supersedes) {
        const prior = rRepo.get(rec.data.supersedes)?.data;
        if (prior) {
          priorTables = prior.tables;
          priorCounters = collectAll(ctx.tx.repo(transparencySnapshotRepo), { cid: prior.snapshotCid })[0]?.data.payload.counters;
        }
      }
      const supOk = verifySuppressedTables(
        rec.data.tables,
        rec.data.totalsVisible,
        priorTables || priorCounters
          ? { ...(priorTables ? { priorTables } : {}), ...(priorCounters ? { priorCounters } : {}) }
          : undefined,
      );
      if (!supOk.ok) return supOk;

      const now = nowIso(ctx);
      const reportPayload = {
        reportId: rec.id,
        relayId: rec.data.relayId,
        periodKey: rec.data.periodKey,
        version: rec.data.version,
        draftEnvelope: rec.data.draftEnvelope,
        contentCid: rec.data.contentCid,
        compilerId: rec.data.compilerId,
        reviewerId,
        publishedAt: now,
      };
      let reportEnvelope;
      try {
        reportEnvelope = structuredClone(
          await options.signStatement(TRANSPARENCY_REPORT_TYPE, reportPayload, rec.data.version, rec.data.draftCid),
        );
        const verified = await options.verifyStatement(reportEnvelope);
        if (verified.author !== reviewerId || verified.type !== TRANSPARENCY_REPORT_TYPE || verified.cid !== reportEnvelope.cid) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      if (utf8PayloadLength(reportEnvelope) > MAX_REPORT_BYTES) {
        return err(appError('PAYLOAD_TOO_LARGE'));
      }

      const verifiedTwoSig = await verifyTwoSignatureReportEnvelope(ctx.tx, reportEnvelope);
      if (!verifiedTwoSig.ok) return verifiedTwoSig;

      const stored = storeVerifiedPublishedReport(ctx, verifiedTwoSig.value, reportEnvelope, undefined, true);
      if (!stored.ok) return stored;

      for (const relay of new Set(input.relayIds)) {
        ctx.tx.sync.enqueue(relay, reportEnvelope);
      }

      return ok({
        reportId: rec.id,
        version: rec.data.version,
        statementCid: reportEnvelope.cid,
        syncState: 'prepared' as const,
      });
    },
  });

  const discard = defineCommand({
    name: 'governance.transparency.discard',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.compile',
    idempotent: true,
    input: z.strictObject({
      reportId: uuid(),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      const who = principalOf(ctx);
      if (!who.ok) return who;
      const actorId = who.value;

      const rRepo = ctx.tx.repo(transparencyReportRepo);
      const rec = rRepo.get(input.reportId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.compilerId !== actorId && rec.data.reviewerId !== actorId) {
        return err(appError('FORBIDDEN'));
      }
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      const next = reportMachine.next(rec.data.status, 'discard');
      if (!next.ok) return err(appError('CONFLICT_STATE'));

      const saved = rRepo.put(
        rec.id,
        { ...rec.data, status: next.value, updatedAt: nowIso(ctx) },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;
      return ok({ reportId: rec.id, status: 'discarded' as const });
    },
  });

  const receive = defineCommand({
    name: 'governance.transparency.receive',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.apply',
    idempotent: true,
    input: z.strictObject({
      envelope: looseEnvelopeSchema,
      receipt: z.looseObject({ receivedAt: z.string().max(64) }).optional(),
      provenance: PROVENANCE,
      ownerConfirmed: z.boolean().optional(),
    }),
    async handler(
      ctx,
      input,
    ): Promise<
      Result<
        {
          readonly reportId?: string;
          readonly stored: boolean;
          readonly status?: string;
          readonly quarantineReason?: string;
          readonly pendingId?: string;
          readonly conflicted?: boolean;
        },
        AppError
      >
    > {
      let size: number;
      try {
        size = utf8PayloadLength(input.envelope);
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      if (size > MAX_REPORT_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));

      const envType = input.envelope.type;

      // Branch 1: incoming compiler-signed draft addressed to a local operator key (reviewer vault).
      if (envType === TRANSPARENCY_DRAFT_TYPE) {
        const who = principalOf(ctx);
        if (!who.ok) return who;
        const localOp = who.value;

        let verifiedDraft;
        try {
          verifiedDraft = await options.verifyStatement(structuredClone(input.envelope));
        } catch {
          return err(appError('VALIDATION_FAILED'));
        }
        if (verifiedDraft.type !== TRANSPARENCY_DRAFT_TYPE || verifiedDraft.cid !== input.envelope.cid) {
          return err(appError('VALIDATION_FAILED'));
        }
        const parsed = transparencyDraftPayloadSchema.safeParse(verifiedDraft.payload);
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        const draft = parsed.data;
        if (draft.reviewerId !== localOp) return err(appError('FORBIDDEN'));

        const operatorKeys = await getOperatorKeys(draft.relayId);
        if (
          draft.compilerId !== verifiedDraft.author ||
          draft.compilerId === draft.reviewerId ||
          !operatorKeys.includes(draft.compilerId) ||
          !operatorKeys.includes(draft.reviewerId)
        ) {
          return err(transparencyError('GOVERNANCE_TRANSPARENCY_SELF_REVIEW'));
        }

        const computedCid = await computeReportContentCid(draft.reportBody);
        if (computedCid !== draft.contentCid) return err(appError('VALIDATION_FAILED'));

        const supOk = verifySuppressedTables(draft.reportBody.tables, draft.reportBody.totalsVisible);
        if (!supOk.ok) return supOk;

        const rRepo = ctx.tx.repo(transparencyReportRepo);
        const existing = rRepo.get(draft.reportId);
        if (existing && existing.data.draftCid === verifiedDraft.cid) {
          return ok({ reportId: existing.id, stored: true, status: existing.data.status });
        }
        const now = nowIso(ctx);
        const saved = rRepo.put(
          draft.reportId,
          {
            tenantId: ctx.tenantId,
            relayId: draft.relayId,
            compilerId: draft.compilerId,
            reviewerId: draft.reviewerId,
            periodKey: draft.periodKey,
            granularity: draft.reportBody.granularity,
            periodStart: draft.reportBody.periodStart,
            periodEnd: draft.reportBody.periodEnd,
            version: draft.version,
            scope: draft.reportBody.scope,
            snapshotCid: draft.snapshotCid,
            coveragePercent: draft.reportBody.coveragePercent,
            tables: draft.reportBody.tables,
            suppressedCellCount: draft.reportBody.suppressedCellCount,
            totalsVisible: draft.reportBody.totalsVisible,
            contentCid: draft.contentCid,
            draftCid: verifiedDraft.cid,
            draftEnvelope: input.envelope,
            ...(draft.reportBody.supersedes ? { supersedes: draft.reportBody.supersedes } : {}),
            ...(draft.reportBody.correctionNote ? { correctionNote: draft.reportBody.correctionNote } : {}),
            status: 'awaiting_review',
            createdAt: now,
            updatedAt: now,
          },
          { expectedRevision: existing?.revision ?? 0 },
        );
        if (!saved.ok) return saved;
        return ok({ reportId: draft.reportId, stored: true, status: 'awaiting_review' as const });
      }

      // Branch 2: incoming public two-signature transparency_report/v1.
      const verified = await verifyTwoSignatureReportEnvelope(ctx.tx, input.envelope);
      if (!verified.ok) return verified;

      // Trust check for scope `transparency` (unless ownerConfirmed or local operator of this relay).
      const localPrincipal = options.localPrincipalId();
      const operatorKeys = await getOperatorKeys(verified.value.payload.relayId);
      const isLocalOperator = localPrincipal !== undefined && operatorKeys.includes(localPrincipal);
      if (!input.ownerConfirmed && !isLocalOperator && options.trustStatus) {
        const trust = await options.trustStatus(verified.value.payload.reviewerId, 'transparency');
        const compilerTrust = trust === 'trusted' ? trust : await options.trustStatus(verified.value.payload.compilerId, 'transparency');
        const effectiveTrust = trust === 'trusted' || compilerTrust === 'trusted' ? 'trusted' : trust === 'paused' || compilerTrust === 'paused' ? 'paused' : 'untrusted';
        if (effectiveTrust !== 'trusted') {
          const reason = effectiveTrust === 'paused' ? 'paused_publisher' : 'untrusted_publisher';
          const pendingId = options.holdPending
            ? await options.holdPending({
                envelope: input.envelope,
                publisherDid: verified.value.payload.reviewerId,
                reason,
              })
            : undefined;
          return ok({
            reportId: verified.value.payload.reportId,
            stored: false,
            ...(pendingId ? { pendingId } : {}),
            quarantineReason: reason,
          });
        }
      }

      const stored = storeVerifiedPublishedReport(ctx, verified.value, input.envelope, undefined, true);
      if (!stored.ok) return stored;
      return ok({
        reportId: stored.value.reportId,
        stored: true,
        status: stored.value.status,
        ...(stored.value.conflicted ? { conflicted: true } : {}),
      });
    },
  });

  const relayUpload = defineCommand({
    name: 'governance.transparency.relay_upload',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.relay_publish',
    idempotent: true,
    surface: 'relay',
    input: z.strictObject({ envelope: looseEnvelopeSchema }),
    async handler(ctx, input) {
      const relayId = options.relayId?.() ?? 'relay:local';
      const operatorKeys = await getOperatorKeys(relayId);
      if (ctx.actor.kind === 'anonymous' || (ctx.actor.kind !== 'system' && !operatorKeys.includes(ctx.actor.id))) {
        return err(appError('FORBIDDEN'));
      }

      const verified = await verifyTwoSignatureReportEnvelope(ctx.tx, input.envelope);
      if (!verified.ok) return verified;
      if (verified.value.payload.relayId !== relayId) {
        return err(appError('FORBIDDEN'));
      }

      // Idempotent by statementCid.
      const existing = collectAll(ctx.tx.repo(transparencyReportRepo), { cid: verified.value.reportCid })[0];
      if (existing && existing.data.relayReceipt) {
        return ok({ statementCid: verified.value.reportCid, relayReceipt: existing.data.relayReceipt });
      }

      // Rate limit: 5 uploads per day per operator key.
      const rate = checkAndRecordRelayRate(
        ctx,
        `transparency_upload:${ctx.actor.id}`,
        DAY_MS,
        MAX_RELAY_UPLOADS_PER_DAY,
      );
      if (!rate.ok) return rate;

      const now = nowIso(ctx);
      let relayReceipt: TransparencyRelayReceipt;
      if (options.signRelayReceipt) {
        relayReceipt = await options.signRelayReceipt(verified.value.reportCid, now);
      } else {
        const digest = await sha256Hex(`${relayId}|${verified.value.reportCid}|${now}`);
        relayReceipt = {
          schema: TRANSPARENCY_RELAY_RECEIPT_SCHEMA,
          relayId,
          receivedAt: now,
          cid: verified.value.reportCid,
          keyId: ctx.actor.id,
          sig: `sig-${digest.slice(0, 40)}`,
        };
      }

      const stored = storeVerifiedPublishedReport(ctx, verified.value, input.envelope, relayReceipt, false);
      if (!stored.ok) return stored;

      return ok({ statementCid: verified.value.reportCid, relayReceipt });
    },
  });

  // ==================== QUERIES (4) ====================

  const getPublished = defineQuery({
    name: 'governance.transparency.get_published',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.read_public',
    surface: 'both',
    auth: 'public',
    input: z.strictObject({
      relayId: relayIdSchema,
      periodKey: periodKeySchema,
      version: z.int().min(1).optional(),
    }),
    async handler(ctx, input) {
      const rows = collectAll(ctx.tx.repo(transparencyReportRepo), {
        relayPeriod: `${input.relayId}|${input.periodKey}`,
      }).filter((r) => r.data.status === 'published' || r.data.status === 'superseded' || r.data.status === 'conflicted');

      const pick =
        input.version !== undefined
          ? rows.find((r) => r.data.version === input.version)
          : rows.find((r) => r.data.status === 'published') ??
            rows.filter((r) => r.data.status === 'conflicted').sort((a, b) => b.data.version - a.data.version)[0];
      if (!pick) return err(appError('NOT_FOUND'));

      const operatorKeys = await getOperatorKeys(pick.data.relayId);
      const operatorListVerified =
        pick.data.reviewerId !== undefined &&
        pick.data.compilerId !== pick.data.reviewerId &&
        operatorKeys.includes(pick.data.compilerId) &&
        operatorKeys.includes(pick.data.reviewerId);

      let compilerSignatureValid = false;
      let reviewerSignatureValid = false;
      if (pick.data.draftEnvelope) {
        try {
          const vd = await options.verifyStatement(structuredClone(pick.data.draftEnvelope));
          compilerSignatureValid = vd.author === pick.data.compilerId && vd.type === TRANSPARENCY_DRAFT_TYPE;
        } catch {
          compilerSignatureValid = false;
        }
      }
      if (pick.data.reportEnvelope) {
        try {
          const vr = await options.verifyStatement(structuredClone(pick.data.reportEnvelope));
          reviewerSignatureValid = vr.author === pick.data.reviewerId && vr.type === TRANSPARENCY_REPORT_TYPE;
        } catch {
          reviewerSignatureValid = false;
        }
      }

      return ok({
        report: toReport(pick.id, pick.revision, pick.data),
        compilerSignatureValid,
        reviewerSignatureValid,
        operatorListVerified,
        conflicted: pick.data.status === 'conflicted',
      });
    },
  });

  const listPublished = defineQuery({
    name: 'governance.transparency.list_published',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.read_public',
    surface: 'both',
    auth: 'public',
    input: z.strictObject({
      relayId: relayIdSchema.optional(),
      cursor: z.string().max(500).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      const repo = ctx.tx.repo(transparencyReportRepo);
      const rows = (input.relayId !== undefined ? collectAll(repo, { relay: input.relayId }) : collectAll(repo))
        .filter((r) => r.data.status === 'published' || r.data.status === 'superseded' || r.data.status === 'conflicted')
        .sort((a, b) => a.id.localeCompare(b.id));

      const start = input.cursor ? rows.findIndex((r) => r.id > input.cursor!) : 0;
      const offset = start < 0 ? rows.length : start;
      const slice = rows.slice(offset, offset + input.limit);
      const last = slice[slice.length - 1];
      const nextCursor = offset + input.limit < rows.length && last ? last.id : undefined;

      return ok({
        items: slice.map((r) => toReport(r.id, r.revision, r.data)),
        ...(nextCursor ? { nextCursor } : {}),
      });
    },
  });

  const preview = defineQuery({
    name: 'governance.transparency.preview',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.compile',
    input: z.strictObject({
      periodKey: z.string().min(1).max(32),
      snapshotCid: z.string().min(1).max(200).optional(),
    }),
    async handler(ctx, input) {
      const who = principalOf(ctx);
      if (!who.ok) return who;

      const parsed = parsePeriodKey(input.periodKey);
      if (!parsed) return err(transparencyError('GOVERNANCE_TRANSPARENCY_PERIOD_INVALID'));

      const sRepo = ctx.tx.repo(transparencySnapshotRepo);
      const snapRec =
        input.snapshotCid !== undefined
          ? collectAll(sRepo, { cid: input.snapshotCid })[0]
          : collectAll(sRepo)
              .filter((r) => r.data.periodKey === input.periodKey)
              .sort((a, b) => b.data.importedAt.localeCompare(a.data.importedAt))[0];
      if (!snapRec) return err(appError('NOT_FOUND'));

      const operatorKeys = await getOperatorKeys(snapRec.data.relayId);
      if (!operatorKeys.includes(who.value)) return err(appError('FORBIDDEN'));

      const suppressed = computeSuppressedTables(snapRec.data.payload.counters);
      if (!suppressed.ok) return suppressed;

      const daysSincePeriodEnd = Math.max(0, Math.floor((ctx.clock.now() - parsed.endMs) / DAY_MS));
      return ok({
        counters: snapRec.data.payload.counters,
        suppressionPreview: suppressed.value,
        coveragePercent: snapRec.data.payload.coverage.coveragePercent,
        daysSincePeriodEnd,
      });
    },
  });

  const relayCounterSnapshot = defineQuery({
    name: 'governance.transparency.relay_counter_snapshot',
    module: TRANSPARENCY_MODULE,
    capability: 'governance.transparency.relay_snapshot',
    surface: 'relay',
    input: z.strictObject({
      periodKey: z.string().min(1).max(32),
    }),
    async handler(ctx, input) {
      const relayId = options.relayId?.() ?? 'relay:local';
      const operatorKeys = await getOperatorKeys(relayId);
      if (ctx.actor.kind === 'anonymous' || (ctx.actor.kind !== 'system' && !operatorKeys.includes(ctx.actor.id))) {
        return err(appError('FORBIDDEN'));
      }

      const parsed = parsePeriodKey(input.periodKey);
      if (!parsed) return err(transparencyError('GOVERNANCE_TRANSPARENCY_PERIOD_INVALID'));
      const granOk = checkGranularityAndOverlap(ctx.tx, relayId, parsed);
      if (!granOk.ok) return granOk;

      const counterRows = collectAll(ctx.tx.repo(transparencyCounterRepo), {
        relayPeriod: `${relayId}|${input.periodKey}`,
      });
      const counters: CounterEntry[] = counterRows
        .map((r) => ({ metric: r.data.metric, dimension: r.data.dimension, count: r.data.count }))
        .sort((a, b) => a.metric.localeCompare(b.metric) || a.dimension.localeCompare(b.dimension));

      const coverage = computeCoverageFromCheckpoints(ctx.tx, relayId, parsed);
      const frozen = ctx.clock.now() >= parsed.frozenAtMs;

      // Deterministic payload with NO generation timestamp -> frozen snapshots produce identical snapshotCid!
      const payload = {
        relayId,
        periodKey: input.periodKey,
        periodStart: parsed.periodStart,
        periodEnd: parsed.periodEnd,
        frozenAt: parsed.frozenAt,
        frozen,
        counters,
        coverage,
      };
      let envelope;
      try {
        envelope = structuredClone(await options.signStatement(TRANSPARENCY_COUNTS_TYPE, payload, 1, null));
      } catch {
        return err(appError('INTERNAL'));
      }

      const sealedSnapshot = options.sealToOperator
        ? await options.sealToOperator(envelope, ctx.actor.id)
        : envelope;

      return ok({
        sealedSnapshot,
        snapshotCid: envelope.cid,
        frozen,
      });
    },
  });

  const statementHandlers = {
    [TRANSPARENCY_DRAFT_TYPE]: (
      ctx: CommandContext,
      input: {
        envelope: { cid: string; type: string; [k: string]: unknown };
        provenance: { originRelay?: string; receivedAt: string };
      },
    ) => receive.handler(ctx, input),
    [TRANSPARENCY_REPORT_TYPE]: (
      ctx: CommandContext,
      input: {
        envelope: { cid: string; type: string; [k: string]: unknown };
        provenance: { originRelay?: string; receivedAt: string };
        ownerConfirmed?: boolean;
      },
    ) => receive.handler(ctx, input),
  } as const;

  const all = [
    recordLegalRequest,
    importSnapshot,
    compute,
    requestReview,
    publish,
    discard,
    receive,
    relayUpload,
    getPublished,
    listPublished,
    preview,
    relayCounterSnapshot,
  ] as const;

  return {
    recordLegalRequest,
    importSnapshot,
    compute,
    requestReview,
    publish,
    discard,
    receive,
    relayUpload,
    getPublished,
    listPublished,
    preview,
    relayCounterSnapshot,
    statementHandlers,
    all,
  };
}
