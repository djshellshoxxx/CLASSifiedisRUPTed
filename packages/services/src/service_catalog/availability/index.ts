// F03.S01.M02 Service availability: calendars, DST-safe slot expansion, overlap-free holds, and optional summaries.
import {
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  timestamp,
  uuidv7String,
  z,
  type AnyDefinition,
  type AppError,
  type CommandContext,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  allRows,
  asLocalCommandContext,
  checkFederationPublishConsent,
  CLOCK_SKEW_TOLERANCE_MS,
  contentDigestCid,
  createDeterministicParticipantPublisher,
  DAY_MS,
  defaultBlockPort,
  isLocalPrincipal,
  MAX_RELAYS_PER_PUBLISH,
  MINUTE_MS,
  type ParticipantStatementPublisherPort,
  type PublicStatementPublisherPort,
  type RelaySyncRecord,
  type ServicesBlockPort,
  type ServicesConsentPort,
  type StatementVerifyPort,
  uuidAnySchema,
  verifyInboundStatementEnvelope,
} from '../../shared.ts';
import {
  AVAILABILITY_MODULE,
  AVAILABILITY_SUMMARY_STATEMENT,
  availabilityBlockAddedView,
  availabilityBookingCancelledView,
  availabilityChangedEvent,
  availabilityDeletionCompletedView,
  availabilityDeviceKeyRevokedView,
  availabilityErrors,
  availabilityQuarantineRepo,
  availabilityQuoteDeclinedView,
  availabilityQuoteExpiredView,
  availabilitySummaryPayloadSchema,
  availabilitySummaryRepo,
  calendarExceptionSchema,
  calendarRepo,
  DEFAULT_HOLD_TTL_MS,
  DEFAULT_TZDB_VERSION,
  EXTEND_WINDOW_MS,
  MAX_EXCEPTIONS,
  MAX_HOLD_TTL_MS,
  MAX_HOLDS_PER_CALENDAR,
  MAX_HOLDS_PER_CLIENT,
  MAX_LIST_SLOTS,
  MAX_LIST_SLOTS_DAYS,
  MAX_WEEKLY_RULES,
  MIN_HOLD_TTL_MS,
  slotCommittedEvent,
  slotHeldEvent,
  slotHoldReleaseReasonSchema,
  slotHoldRepo,
  slotReleasedEvent,
  SUMMARY_EXPIRY_DAYS,
  summaryGranularitySchema,
  weeklyRuleSchema,
  type AvailabilityCalendar,
  type AvailabilitySummaryPayload,
  type SlotHold,
  type SlotHoldReleaseReason,
} from './schema.ts';
import {
  diffDaysBetweenDates,
  expandSlotsForRange,
  formatUtcInZone,
  generateSummaryWindows,
  isCanonicalIanaTimeZone,
  isGeneratedSlot,
  LOCAL_DATE_RE,
  parseLocalDate,
  validateDayWindows,
  validateWeeklyRules,
} from './tz.ts';

export * from './schema.ts';
export * from './tz.ts';

export interface AvailabilityOptions {
  localPrincipal(): string;
  readonly tzdbVersion?: string;
  readonly blocks?: ServicesBlockPort;
  readonly consent?: ServicesConsentPort;
  readonly publicPublisher?: PublicStatementPublisherPort;
  readonly participantPublisher?: ParticipantStatementPublisherPort;
  readonly verifyStatement?: StatementVerifyPort;
  /** Optional offering-provider check for incoming summaries naming an offeringId (F03.S01.M02 05.R02). */
  offeringProviderOf?(tx: ReadScope, offeringId: string): string | undefined;
}

/** True when `[s1, e1)` and `[s2, e2)` overlap once calendar before/after buffers are applied. */
export function intervalsOverlapWithBuffers(
  s1: number,
  e1: number,
  s2: number,
  e2: number,
  bufferBeforeMinutes: number,
  bufferAfterMinutes: number,
): boolean {
  const beforeMs = bufferBeforeMinutes * MINUTE_MS;
  const afterMs = bufferAfterMinutes * MINUTE_MS;
  return s1 - beforeMs < e2 + afterMs && s2 - beforeMs < e1 + afterMs;
}

/** True when a stored hold is currently active (committed, or held and not past expiresAt). */
export function isHoldActiveAt(hold: SlotHold, nowMs: number): boolean {
  if (hold.status === 'committed') return true;
  if (hold.status === 'held') return Date.parse(hold.expiresAt) > nowMs;
  return false;
}

/** Finds an offering-specific calendar first, falling back to the provider-wide calendar (F03.S01.M01 V11 / F03.S02.M01). */
export function findCalendarForProvider(
  tx: ReadScope,
  providerId: string,
  offeringId?: string,
): StoredRecord<AvailabilityCalendar> | undefined {
  if (offeringId) {
    const specific = tx.repo(calendarRepo).query({
      where: { providerOffering: `${providerId}\u0001${offeringId}` },
      limit: 1,
    });
    if (specific.ok && specific.value.items[0]) return specific.value.items[0];
  }
  const wide = tx.repo(calendarRepo).query({
    where: { providerOffering: `${providerId}\u0001*` },
    limit: 1,
  });
  return wide.ok ? wide.value.items[0] : undefined;
}

function calendarHolds(tx: ReadScope, calendarId: string): StoredRecord<SlotHold>[] {
  return allRows((cursor) =>
    tx.repo(slotHoldRepo).query({ where: { calendar: calendarId }, limit: 500, ...(cursor ? { cursor } : {}) }),
  );
}

/**
 * Transitions any held holds past `nowMs` to `'expired'` and emits `services.slot.released` (reason `'expired'`).
 */
export function sweepExpiredHolds(
  ctx: CommandContext,
  calendarId?: string,
): Result<{ readonly expiredIds: readonly string[] }, AppError> {
  const nowMs = ctx.clock.now();
  const nowIso = ctx.clock.iso();
  const rows = calendarId
    ? allRows((cursor) =>
        ctx.tx.repo(slotHoldRepo).query({
          where: { calendarStatus: `${calendarId}\u0001held` },
          limit: 500,
          ...(cursor ? { cursor } : {}),
        }),
      )
    : allRows((cursor) => ctx.tx.repo(slotHoldRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) })).filter(
        (r) => r.data.status === 'held',
      );

  const expiredIds: string[] = [];
  for (const row of rows) {
    if (Date.parse(row.data.expiresAt) > nowMs) continue;
    const saved = ctx.tx.repo(slotHoldRepo).put(
      row.id,
      {
        ...row.data,
        status: 'expired',
        releaseReason: 'expired',
        releasedAt: nowIso,
        revision: row.revision + 1,
      },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    expiredIds.push(row.id);
    ctx.emit(slotReleasedEvent, {
      aggregate: { type: 'slot_hold', id: row.id },
      revision: saved.value.revision,
      payload: {
        holdId: row.id,
        calendarId: row.data.calendarId,
        ...(row.data.quoteId ? { quoteId: row.data.quoteId } : {}),
        reason: 'expired',
      },
    });
  }
  return ok({ expiredIds });
}

/**
 * Re-evaluates all active held holds on a calendar after a rule, exception, or tzdb change.
 * Any held hold whose UTC interval is no longer generated or whose local wall-clock time moved
 * is flagged `needsReconfirmation: true`. Committed holds keep their UTC intervals unchanged.
 */
export function flagAffectedHoldsInTx(
  tx: WriteScope,
  calendar: AvailabilityCalendar,
  nowMs: number,
  checkLocalMove = false,
): Result<string[], AppError> {
  const holds = calendarHolds(tx, calendar.id);
  const affected: string[] = [];
  for (const row of holds) {
    const h = row.data;
    if (h.status !== 'held' || Date.parse(h.expiresAt) <= nowMs) continue;
    const startMs = Date.parse(h.startUtc);
    const endMs = Date.parse(h.endUtc);
    const durationMinutes = Math.round((endMs - startMs) / MINUTE_MS);
    const stillGenerated = isGeneratedSlot({
      timeZone: calendar.timeZone,
      weeklyRules: calendar.weeklyRules,
      exceptions: calendar.exceptions,
      startUtcMs: startMs,
      durationMinutes,
    });
    const currentWall = formatUtcInZone(startMs, calendar.timeZone).startLocal;
    const wallMoved = checkLocalMove && h.localWallStart !== undefined && h.localWallStart !== currentWall;
    if (!stillGenerated || wallMoved) {
      affected.push(row.id);
      if (!h.needsReconfirmation || h.kept) {
        const saved = tx.repo(slotHoldRepo).put(
          row.id,
          {
            ...h,
            needsReconfirmation: true,
            kept: false,
            revision: row.revision + 1,
          },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
      }
    }
  }
  return ok(affected);
}

/** Internal/cross-module transactional slot hold helper used by F03.S01.M02 and F03.S02.M01. */
export function holdSlotInTx(
  ctx: CommandContext,
  input: {
    readonly calendarId: string;
    readonly startUtc: string;
    readonly durationMinutes: number;
    readonly holderId: string;
    readonly quoteId?: string;
    readonly ttlMs?: number;
    readonly reholdOf?: string;
  },
  blocks: ServicesBlockPort = defaultBlockPort,
): Result<{ readonly holdId: string; readonly expiresAt: string; readonly revision: number }, AppError> {
  const calRow = ctx.tx.repo(calendarRepo).get(input.calendarId);
  if (!calRow) return err(appError('NOT_FOUND'));
  const cal = calRow.data;

  if (blocks.isBlockedEither(cal.providerId, input.holderId)) {
    return err(appError('BLOCKED_PARTY'));
  }

  const ttlMs = input.ttlMs ?? DEFAULT_HOLD_TTL_MS;
  if (!Number.isInteger(ttlMs) || ttlMs < MIN_HOLD_TTL_MS || ttlMs > MAX_HOLD_TTL_MS) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ttlMs', code: 'OUT_OF_RANGE' }] }));
  }
  if (
    !Number.isInteger(input.durationMinutes) ||
    input.durationMinutes < 15 ||
    input.durationMinutes > 1440 ||
    input.durationMinutes % 15 !== 0
  ) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'durationMinutes', code: 'INVALID_DURATION' }] }));
  }

  const startMs = Date.parse(input.startUtc);
  const nowMs = ctx.clock.now();
  if (Number.isNaN(startMs)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'startUtc', code: 'INVALID_TIMESTAMP' }] }));
  }

  // Sweep stale holds first so expired holds never block new ones.
  const swept = sweepExpiredHolds(ctx, cal.id);
  if (!swept.ok) return swept;

  // V04: notice, horizon, and generated slot check (skipping minNotice only for a re-hold on a still-valid quote).
  const minAllowedMs = input.reholdOf ? nowMs : nowMs + cal.minNoticeMinutes * MINUTE_MS;
  const maxAllowedMs = nowMs + cal.horizonDays * DAY_MS;
  if (startMs < minAllowedMs || startMs > maxAllowedMs) {
    return err(availabilityErrors.make('SERVICES_SLOT_UNAVAILABLE', { params: { reason: 'outside_window' } }));
  }
  if (
    !isGeneratedSlot({
      timeZone: cal.timeZone,
      weeklyRules: cal.weeklyRules,
      exceptions: cal.exceptions,
      startUtcMs: startMs,
      durationMinutes: input.durationMinutes,
    })
  ) {
    return err(availabilityErrors.make('SERVICES_SLOT_UNAVAILABLE', { params: { reason: 'not_generated' } }));
  }

  const endMs = startMs + input.durationMinutes * MINUTE_MS;
  const existingHolds = calendarHolds(ctx.tx, cal.id);

  // V05: overlap check (including buffers) against all active held & committed holds.
  let activeCalendarHeld = 0;
  let activeClientHeld = 0;
  for (const row of existingHolds) {
    const h = row.data;
    if (!isHoldActiveAt(h, nowMs)) continue;
    if (h.status === 'held') {
      activeCalendarHeld += 1;
      if (h.holderId === input.holderId) activeClientHeld += 1;
    }
    const hs = Date.parse(h.startUtc);
    const he = Date.parse(h.endUtc);
    if (intervalsOverlapWithBuffers(startMs, endMs, hs, he, cal.bufferBeforeMinutes, cal.bufferAfterMinutes)) {
      return err(availabilityErrors.make('SERVICES_SLOT_UNAVAILABLE', { params: { reason: 'overlap' } }));
    }
  }

  // V06: per-client (3) and per-calendar (50) active hold caps.
  if (activeClientHeld >= MAX_HOLDS_PER_CLIENT || activeCalendarHeld >= MAX_HOLDS_PER_CALENDAR) {
    return err(availabilityErrors.make('SERVICES_HOLD_LIMIT'));
  }

  const holdId = ctx.ids.next();
  const heldAt = ctx.clock.iso();
  const expiresAt = new Date(nowMs + ttlMs).toISOString();
  const endUtc = new Date(endMs).toISOString();
  const localWallStart = formatUtcInZone(startMs, cal.timeZone).startLocal;

  const hold: SlotHold = {
    id: holdId,
    calendarId: cal.id,
    startUtc: input.startUtc,
    endUtc,
    ...(input.quoteId ? { quoteId: input.quoteId } : {}),
    holderId: input.holderId,
    status: 'held',
    heldAt,
    expiresAt,
    ...(input.reholdOf ? { reholdOf: input.reholdOf } : {}),
    needsReconfirmation: false,
    kept: false,
    localWallStart,
    revision: 1,
  };
  const saved = ctx.tx.repo(slotHoldRepo).put(holdId, hold, { expectedRevision: 0 });
  if (!saved.ok) return saved;

  ctx.emit(slotHeldEvent, {
    aggregate: { type: 'slot_hold', id: holdId },
    revision: saved.value.revision,
    payload: {
      holdId,
      calendarId: cal.id,
      ...(input.quoteId ? { quoteId: input.quoteId } : {}),
      holderId: input.holderId,
      startUtc: input.startUtc,
      endUtc,
      expiresAt,
      ...(input.reholdOf ? { reholdOf: input.reholdOf } : {}),
      needsReconfirmation: false,
    },
  });

  return ok({ holdId, expiresAt, revision: saved.value.revision });
}

/** Internal/cross-module transactional hold extension (once per hold, on verified acceptance receipt). */
export function extendHoldInTx(
  ctx: CommandContext,
  input: { readonly holdId: string; readonly expectedRevision: number; readonly acceptanceReceivedAt: string },
): Result<{ readonly holdId: string; readonly revision: number; readonly expiresAt: string }, AppError> {
  const row = ctx.tx.repo(slotHoldRepo).get(input.holdId);
  if (!row) return err(appError('NOT_FOUND'));
  const h = row.data;
  if (h.status !== 'held') return err(appError('CONFLICT_STATE'));
  if (row.revision !== input.expectedRevision) {
    return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
  }
  const nowMs = ctx.clock.now();
  if (Date.parse(h.expiresAt) <= nowMs) return err(appError('EXPIRED'));
  if (h.extendedAt !== undefined) return err(appError('CONFLICT_STATE', { params: { reason: 'already_extended' } }));

  const receiptMs = Date.parse(input.acceptanceReceivedAt);
  if (Number.isNaN(receiptMs)) return err(appError('VALIDATION_FAILED'));
  const targetMs = receiptMs + EXTEND_WINDOW_MS;
  const maxAllowedMs = nowMs + EXTEND_WINDOW_MS;
  // V10: new expiresAt must be no later than now + 24 hours.
  if (targetMs > maxAllowedMs) {
    return err(appError('CONFLICT_STATE', { params: { reason: 'extend_exceeds_24h' } }));
  }
  const oldExpiresMs = Date.parse(h.expiresAt);
  const newExpiresMs = oldExpiresMs <= maxAllowedMs ? Math.max(oldExpiresMs, targetMs) : targetMs;
  const expiresAt = new Date(newExpiresMs).toISOString();

  const saved = ctx.tx.repo(slotHoldRepo).put(
    row.id,
    {
      ...h,
      expiresAt,
      extendedAt: ctx.clock.iso(),
      revision: row.revision + 1,
    },
    { expectedRevision: row.revision },
  );
  if (!saved.ok) return saved;

  ctx.emit(slotHeldEvent, {
    aggregate: { type: 'slot_hold', id: row.id },
    revision: saved.value.revision,
    payload: {
      holdId: row.id,
      calendarId: h.calendarId,
      ...(h.quoteId ? { quoteId: h.quoteId } : {}),
      holderId: h.holderId,
      startUtc: h.startUtc,
      endUtc: h.endUtc,
      expiresAt,
      ...(h.reholdOf ? { reholdOf: h.reholdOf } : {}),
      needsReconfirmation: h.needsReconfirmation,
    },
  });

  return ok({ holdId: row.id, revision: saved.value.revision, expiresAt });
}

/** Internal/cross-module transactional hold commit (atomic with booking confirmation in F03.S02.M01). */
export function commitHoldInTx(
  ctx: CommandContext,
  input: { readonly holdId: string; readonly expectedRevision: number },
): Result<{ readonly holdId: string; readonly revision: number }, AppError> {
  const row = ctx.tx.repo(slotHoldRepo).get(input.holdId);
  if (!row) return err(appError('NOT_FOUND'));
  const h = row.data;
  if (h.status !== 'held') return err(appError('CONFLICT_STATE'));
  if (row.revision !== input.expectedRevision) {
    return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
  }
  const nowMs = ctx.clock.now();
  if (Date.parse(h.expiresAt) <= nowMs) return err(appError('EXPIRED'));
  // V09: refuse commit while needsReconfirmation is true.
  if (h.needsReconfirmation) {
    return err(availabilityErrors.make('SERVICES_SLOT_UNAVAILABLE', { params: { reason: 'needs_reconfirmation' } }));
  }

  const calRow = ctx.tx.repo(calendarRepo).get(h.calendarId);
  if (!calRow) return err(appError('NOT_FOUND'));
  const cal = calRow.data;

  const startMs = Date.parse(h.startUtc);
  const endMs = Date.parse(h.endUtc);
  const durationMinutes = Math.round((endMs - startMs) / MINUTE_MS);

  // V09: interval must still be generated OR explicitly kept via services.slot.reconfirm.
  if (
    !h.kept &&
    !isGeneratedSlot({
      timeZone: cal.timeZone,
      weeklyRules: cal.weeklyRules,
      exceptions: cal.exceptions,
      startUtcMs: startMs,
      durationMinutes,
    })
  ) {
    return err(availabilityErrors.make('SERVICES_SLOT_UNAVAILABLE', { params: { reason: 'rule_removed' } }));
  }

  // Re-check overlap with any other active held/committed hold.
  for (const other of calendarHolds(ctx.tx, cal.id)) {
    if (other.id === row.id || !isHoldActiveAt(other.data, nowMs)) continue;
    if (
      intervalsOverlapWithBuffers(
        startMs,
        endMs,
        Date.parse(other.data.startUtc),
        Date.parse(other.data.endUtc),
        cal.bufferBeforeMinutes,
        cal.bufferAfterMinutes,
      )
    ) {
      return err(availabilityErrors.make('SERVICES_SLOT_UNAVAILABLE', { params: { reason: 'overlap' } }));
    }
  }

  const saved = ctx.tx.repo(slotHoldRepo).put(
    row.id,
    { ...h, status: 'committed', revision: row.revision + 1 },
    { expectedRevision: row.revision },
  );
  if (!saved.ok) return saved;

  ctx.emit(slotCommittedEvent, {
    aggregate: { type: 'slot_hold', id: row.id },
    revision: saved.value.revision,
    payload: {
      holdId: row.id,
      calendarId: h.calendarId,
      ...(h.quoteId ? { quoteId: h.quoteId } : {}),
      startUtc: h.startUtc,
      endUtc: h.endUtc,
    },
  });

  return ok({ holdId: row.id, revision: saved.value.revision });
}

/** Internal/cross-module transactional hold release. */
export function releaseHoldInTx(
  ctx: CommandContext,
  input: {
    readonly holdId: string;
    readonly expectedRevision?: number;
    readonly reason: SlotHoldReleaseReason;
    readonly allowCommitted?: boolean;
  },
): Result<{ readonly holdId: string; readonly revision: number }, AppError> {
  const row = ctx.tx.repo(slotHoldRepo).get(input.holdId);
  if (!row) return err(appError('NOT_FOUND'));
  const h = row.data;
  const canRelease = h.status === 'held' || (h.status === 'committed' && (input.allowCommitted || input.reason === 'booking_cancelled'));
  if (!canRelease) return err(appError('CONFLICT_STATE'));
  if (input.expectedRevision !== undefined && row.revision !== input.expectedRevision) {
    return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
  }

  const saved = ctx.tx.repo(slotHoldRepo).put(
    row.id,
    {
      ...h,
      status: 'released',
      releaseReason: input.reason,
      releasedAt: ctx.clock.iso(),
      revision: row.revision + 1,
    },
    { expectedRevision: row.revision },
  );
  if (!saved.ok) return saved;

  ctx.emit(slotReleasedEvent, {
    aggregate: { type: 'slot_hold', id: row.id },
    revision: saved.value.revision,
    payload: {
      holdId: row.id,
      calendarId: h.calendarId,
      ...(h.quoteId ? { quoteId: h.quoteId } : {}),
      reason: input.reason,
    },
  });

  return ok({ holdId: row.id, revision: saved.value.revision });
}

/** Verifies and stores a received availability summary (highest seq per provider+offering; 5m expiry tolerance). */
export async function ingestAvailabilitySummary(
  ctx: CommandContext,
  rawEnvelope: unknown,
  options: Pick<AvailabilityOptions, 'verifyStatement' | 'offeringProviderOf'> = {},
): Promise<Result<{ readonly accepted: boolean; readonly quarantined?: boolean; readonly reason?: string }, AppError>> {
  const verified = await verifyInboundStatementEnvelope(rawEnvelope, options.verifyStatement);
  if (!verified.ok) {
    ctx.tx.repo(availabilityQuarantineRepo).put(
      ctx.ids.next(),
      { reason: 'signature_invalid', at: ctx.clock.iso() },
      { expectedRevision: 0 },
    );
    return ok({ accepted: false, quarantined: true, reason: 'signature_invalid' });
  }
  const env = verified.value;
  if (env.type !== AVAILABILITY_SUMMARY_STATEMENT) {
    ctx.tx.repo(availabilityQuarantineRepo).put(
      ctx.ids.next(),
      { cid: env.cid, reason: 'wrong_statement_type', author: env.author, at: ctx.clock.iso() },
      { expectedRevision: 0 },
    );
    return ok({ accepted: false, quarantined: true, reason: 'wrong_statement_type' });
  }
  const parsed = availabilitySummaryPayloadSchema.safeParse(env.payload);
  if (!parsed.success) {
    ctx.tx.repo(availabilityQuarantineRepo).put(
      ctx.ids.next(),
      { cid: env.cid, reason: 'schema_invalid', author: env.author, at: ctx.clock.iso() },
      { expectedRevision: 0 },
    );
    return ok({ accepted: false, quarantined: true, reason: 'schema_invalid' });
  }
  const payload = parsed.data;
  if (payload.providerId !== env.author) {
    ctx.tx.repo(availabilityQuarantineRepo).put(
      ctx.ids.next(),
      { cid: env.cid, reason: 'provider_mismatch', author: env.author, at: ctx.clock.iso() },
      { expectedRevision: 0 },
    );
    return ok({ accepted: false, quarantined: true, reason: 'provider_mismatch' });
  }
  if (payload.offeringId && options.offeringProviderOf) {
    const offeringProvider = options.offeringProviderOf(ctx.tx, payload.offeringId);
    if (offeringProvider !== undefined && offeringProvider !== payload.providerId) {
      ctx.tx.repo(availabilityQuarantineRepo).put(
        ctx.ids.next(),
        { cid: env.cid, reason: 'offering_provider_mismatch', author: env.author, at: ctx.clock.iso() },
        { expectedRevision: 0 },
      );
      return ok({ accepted: false, quarantined: true, reason: 'offering_provider_mismatch' });
    }
  }
  if (Date.parse(payload.expiresAt) + CLOCK_SKEW_TOLERANCE_MS < ctx.clock.now()) {
    return ok({ accepted: false, reason: 'expired' });
  }
  const summaryKey = `${payload.providerId}\u0001${payload.offeringId ?? '*'}`;
  const existing = ctx.tx.repo(availabilitySummaryRepo).get(summaryKey);
  if (existing && existing.data.seq >= payload.seq) {
    return ok({ accepted: false, reason: 'stale_seq' });
  }
  const saved = ctx.tx.repo(availabilitySummaryRepo).put(
    summaryKey,
    {
      summaryKey,
      providerId: payload.providerId,
      ...(payload.offeringId ? { offeringId: payload.offeringId } : {}),
      cid: env.cid,
      seq: payload.seq,
      payload,
      envelope: env.envelope,
      receivedAt: ctx.clock.iso(),
      signatureValid: true,
    },
    { expectedRevision: existing?.revision ?? 0 },
  );
  return saved.ok ? ok({ accepted: true }) : saved;
}

const setRulesInput = z.strictObject({
  calendarId: uuidv7String().optional(),
  offeringId: uuidv7String().optional(),
  timeZone: z.string().min(1).max(64),
  weeklyRules: z.array(weeklyRuleSchema).max(MAX_WEEKLY_RULES),
  bufferBeforeMinutes: z.int().min(0).max(120),
  bufferAfterMinutes: z.int().min(0).max(120),
  minNoticeMinutes: z.int().min(0).max(20_160),
  horizonDays: z.int().min(1).max(180),
  expectedRevision: z.int().min(1).optional(),
});

const addExceptionInput = z.strictObject({
  calendarId: uuidv7String(),
  expectedRevision: z.int().min(1),
  exception: calendarExceptionSchema,
});

const removeExceptionInput = z.strictObject({
  calendarId: uuidv7String(),
  expectedRevision: z.int().min(1),
  localDate: z.string().regex(LOCAL_DATE_RE),
});

const publishSummaryInput = z.strictObject({
  calendarId: uuidv7String(),
  offeringId: uuidv7String().optional(),
  destinations: z.array(z.string().min(1).max(256)).min(1).max(MAX_RELAYS_PER_PUBLISH),
  granularity: summaryGranularitySchema,
  prv6Acknowledged: z.boolean(),
});

const slotHoldInput = z.strictObject({
  calendarId: uuidv7String(),
  startUtc: timestamp(),
  durationMinutes: z.int().min(15).max(1440),
  holderId: z.string().min(1).max(200),
  quoteId: uuidAnySchema.optional(),
  ttlMs: z.int().optional(),
  reholdOf: uuidv7String().optional(),
});

const slotExtendInput = z.strictObject({
  holdId: uuidv7String(),
  expectedRevision: z.int().min(1),
  acceptanceReceivedAt: timestamp(),
});

const slotReconfirmInput = z.strictObject({
  holdId: uuidv7String(),
  expectedRevision: z.int().min(1),
  keep: z.literal(true),
});

const slotReleaseInput = z.strictObject({
  holdId: uuidv7String(),
  expectedRevision: z.int().min(1),
  reason: slotHoldReleaseReasonSchema.optional(),
});

const slotCommitInput = z.strictObject({
  holdId: uuidv7String(),
  expectedRevision: z.int().min(1),
});

const listSlotsInput = z.strictObject({
  calendarId: uuidv7String(),
  fromDate: z.string().regex(LOCAL_DATE_RE),
  toDate: z.string().regex(LOCAL_DATE_RE),
  durationMinutes: z.int().min(15).max(1440),
});

const getCalendarInput = z.strictObject({
  calendarId: uuidv7String(),
});

export function availabilityDefinitions(options: AvailabilityOptions) {
  const me = () => options.localPrincipal();
  const blocks = options.blocks ?? defaultBlockPort;
  const tzdbVersion = options.tzdbVersion ?? DEFAULT_TZDB_VERSION;
  const participantPublisher: ParticipantStatementPublisherPort =
    options.participantPublisher ?? createDeterministicParticipantPublisher();

  function requireOwnedCalendar(tx: ReadScope, calendarId: string): Result<StoredRecord<AvailabilityCalendar>, AppError> {
    const row = tx.repo(calendarRepo).get(calendarId);
    if (!row) return err(appError('NOT_FOUND'));
    if (row.data.providerId !== me()) return err(appError('FORBIDDEN'));
    return ok(row);
  }

  function requireOwnedHold(
    tx: ReadScope,
    holdId: string,
  ): Result<{ readonly hold: StoredRecord<SlotHold>; readonly calendar: StoredRecord<AvailabilityCalendar> }, AppError> {
    const hold = tx.repo(slotHoldRepo).get(holdId);
    if (!hold) return err(appError('NOT_FOUND'));
    const cal = tx.repo(calendarRepo).get(hold.data.calendarId);
    if (!cal) return err(appError('NOT_FOUND'));
    if (cal.data.providerId !== me()) return err(appError('FORBIDDEN'));
    return ok({ hold, calendar: cal });
  }

  function publishSummaryForCalendar(
    ctx: CommandContext,
    calRow: StoredRecord<AvailabilityCalendar>,
    params: {
      readonly offeringId?: string;
      readonly destinations: readonly string[];
      readonly granularity: 'slot' | 'day_part';
    },
  ): Result<
    {
      readonly summaryCid: string;
      readonly seq: number;
      readonly expiresAt: string;
      readonly syncState: Record<string, RelaySyncRecord>;
    },
    AppError
  > {
    const cal = calRow.data;
    const relayDests: string[] = [];
    const clientDests: string[] = [];
    for (const dest of params.destinations) {
      if (dest.startsWith('did:')) clientDests.push(dest);
      else relayDests.push(dest);
    }

    // V12: check federation_publish consent for EVERY relay destination BEFORE signing anything.
    for (const relayId of relayDests) {
      const consentRes = checkFederationPublishConsent(ctx.tx, relayId, options.consent);
      if (!consentRes.ok) return consentRes;
      if (!consentRes.value) {
        return err(availabilityErrors.make('SERVICES_PUBLISH_CONSENT_MISSING', { params: { relayId } }));
      }
    }
    // Check block status for every client destination.
    for (const clientDid of clientDests) {
      if (blocks.isBlockedEither(cal.providerId, clientDid)) {
        return err(appError('BLOCKED_PARTY'));
      }
    }

    const nowMs = ctx.clock.now();
    const issuedAt = ctx.clock.iso();
    const expiresAt = new Date(nowMs + SUMMARY_EXPIRY_DAYS * DAY_MS).toISOString();
    const nextSeq = cal.summarySeq + 1;

    // Allowlisted payload built strictly from rules & exceptions — NEVER includes holds, bookings, or clients.
    const windows = generateSummaryWindows({
      timeZone: cal.timeZone,
      weeklyRules: cal.weeklyRules,
      exceptions: cal.exceptions,
      nowMs,
      granularity: params.granularity,
    });
    const payload: AvailabilitySummaryPayload = {
      providerId: cal.providerId,
      ...((params.offeringId ?? cal.offeringId) ? { offeringId: params.offeringId ?? cal.offeringId } : {}),
      timeZone: cal.timeZone,
      windows,
      granularity: params.granularity,
      issuedAt,
      expiresAt,
      seq: nextSeq,
      prev: cal.summaryCid ?? null,
    };

    let summaryCid: string | undefined;
    let signerKeyId: string | undefined;

    if (relayDests.length > 0) {
      if (options.publicPublisher) {
        const pub = options.publicPublisher.publish(ctx.tx, {
          type: AVAILABILITY_SUMMARY_STATEMENT,
          audience: 'public',
          payload,
          relayIds: relayDests,
        });
        if (!pub.ok) return pub;
        summaryCid = pub.value.cid;
        signerKeyId = pub.value.signerKeyId;
      } else {
        summaryCid = contentDigestCid({ type: AVAILABILITY_SUMMARY_STATEMENT, payload });
      }
    }

    if (clientDests.length > 0) {
      const sent = participantPublisher.publish(ctx.tx, {
        type: AVAILABILITY_SUMMARY_STATEMENT,
        audience: 'participants',
        payload,
        recipients: clientDests,
      });
      if (!sent.ok) return sent;
      if (!summaryCid) summaryCid = sent.value.cid;
    }

    const finalCid = summaryCid ?? contentDigestCid({ type: AVAILABILITY_SUMMARY_STATEMENT, payload });
    const syncState: Record<string, RelaySyncRecord> = { ...cal.syncState };
    for (const dest of params.destinations) {
      syncState[dest] = { state: 'prepared', at: issuedAt };
    }

    const saved = ctx.tx.repo(calendarRepo).put(
      calRow.id,
      {
        ...cal,
        summaryCid: finalCid,
        summarySeq: nextSeq,
        summaryExpiresAt: expiresAt,
        summaryGranularity: params.granularity,
        ...(signerKeyId ? { summarySignerKeyId: signerKeyId } : {}),
        summaryDestinations: [...params.destinations],
        syncState,
        revision: calRow.revision + 1,
        updatedAt: issuedAt,
      },
      { expectedRevision: calRow.revision },
    );
    if (!saved.ok) return saved;

    return ok({ summaryCid: finalCid, seq: nextSeq, expiresAt, syncState });
  }

  // 1. services.calendar.set_rules
  const setRules = defineCommand({
    name: 'services.calendar.set_rules',
    module: AVAILABILITY_MODULE,
    capability: 'services.calendar.set_rules',
    idempotent: true,
    input: setRulesInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      if (!isCanonicalIanaTimeZone(input.timeZone)) {
        return err(availabilityErrors.make('SERVICES_TZ_UNKNOWN', { params: { timeZone: input.timeZone } }));
      }
      if (!validateWeeklyRules(input.weeklyRules)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'weeklyRules', code: 'INVALID_RULES' }] }));
      }

      const nowIso = ctx.clock.iso();
      const nowMs = ctx.clock.now();
      const providerId = me();

      if (input.calendarId) {
        const owned = requireOwnedCalendar(ctx.tx, input.calendarId);
        if (!owned.ok) return owned;
        if (input.expectedRevision !== undefined && owned.value.revision !== input.expectedRevision) {
          return err(appError('CONFLICT_REVISION', { params: { currentRevision: owned.value.revision } }));
        }
        const swept = sweepExpiredHolds(ctx, owned.value.id);
        if (!swept.ok) return swept;

        const nextCal: AvailabilityCalendar = {
          ...owned.value.data,
          ...(input.offeringId !== undefined ? { offeringId: input.offeringId } : {}),
          timeZone: input.timeZone,
          tzdbVersion,
          weeklyRules: input.weeklyRules,
          bufferBeforeMinutes: input.bufferBeforeMinutes,
          bufferAfterMinutes: input.bufferAfterMinutes,
          minNoticeMinutes: input.minNoticeMinutes,
          horizonDays: input.horizonDays,
          revision: owned.value.revision + 1,
          updatedAt: nowIso,
        };
        const saved = ctx.tx.repo(calendarRepo).put(owned.value.id, nextCal, { expectedRevision: owned.value.revision });
        if (!saved.ok) return saved;

        const tzChanged = owned.value.data.timeZone !== input.timeZone || owned.value.data.tzdbVersion !== tzdbVersion;
        const flagged = flagAffectedHoldsInTx(ctx.tx, saved.value.data, nowMs, tzChanged);
        if (!flagged.ok) return flagged;

        ctx.emit(availabilityChangedEvent, {
          aggregate: { type: 'availability_calendar', id: saved.value.id },
          revision: saved.value.revision,
          payload: {
            calendarId: saved.value.id,
            providerId,
            revision: saved.value.revision,
            reason: owned.value.data.tzdbVersion !== tzdbVersion ? 'tzdb' : 'rules',
            affectedHoldIds: flagged.value,
          },
        });
        return ok({ calendarId: saved.value.id, revision: saved.value.revision, affectedHoldIds: flagged.value });
      }

      const calendarId = ctx.ids.next();
      const calendar: AvailabilityCalendar = {
        id: calendarId,
        tenantId: ctx.tenantId,
        providerId,
        ...(input.offeringId ? { offeringId: input.offeringId } : {}),
        timeZone: input.timeZone,
        tzdbVersion,
        weeklyRules: input.weeklyRules,
        exceptions: [],
        bufferBeforeMinutes: input.bufferBeforeMinutes,
        bufferAfterMinutes: input.bufferAfterMinutes,
        minNoticeMinutes: input.minNoticeMinutes,
        horizonDays: input.horizonDays,
        summarySeq: 0,
        syncState: {},
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(calendarRepo).put(calendarId, calendar, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(availabilityChangedEvent, {
        aggregate: { type: 'availability_calendar', id: calendarId },
        revision: saved.value.revision,
        payload: {
          calendarId,
          providerId,
          revision: saved.value.revision,
          reason: 'rules',
          affectedHoldIds: [],
        },
      });
      return ok({ calendarId, revision: saved.value.revision, affectedHoldIds: [] as string[] });
    },
  });

  // 2. services.calendar.add_exception
  const addException = defineCommand({
    name: 'services.calendar.add_exception',
    module: AVAILABILITY_MODULE,
    capability: 'services.calendar.set_rules',
    idempotent: true,
    input: addExceptionInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const owned = requireOwnedCalendar(ctx.tx, input.calendarId);
      if (!owned.ok) return owned;
      if (owned.value.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: owned.value.revision } }));
      }
      const cal = owned.value.data;
      if (!parseLocalDate(input.exception.localDate)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'exception.localDate', code: 'INVALID_DATE' }] }));
      }
      // V07: within horizon + 30 days and <= 200 exceptions.
      const todayLocal = formatUtcInZone(ctx.clock.now(), cal.timeZone).localDate;
      const diff = diffDaysBetweenDates(todayLocal, input.exception.localDate);
      if (diff === null || diff < -1 || diff > cal.horizonDays + 30) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'exception.localDate', code: 'OUT_OF_HORIZON' }] }));
      }
      if (input.exception.kind === 'closed') {
        if (input.exception.windows && input.exception.windows.length > 0) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'exception.windows', code: 'WINDOWS_NOT_ALLOWED' }] }));
        }
      } else {
        if (!input.exception.windows || input.exception.windows.length === 0 || !validateDayWindows(input.exception.windows)) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'exception.windows', code: 'INVALID_WINDOWS' }] }));
        }
      }

      const swept = sweepExpiredHolds(ctx, cal.id);
      if (!swept.ok) return swept;

      const others = cal.exceptions.filter((e) => e.localDate !== input.exception.localDate);
      if (others.length >= MAX_EXCEPTIONS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'exceptions', code: 'MAX_EXCEEDED' }] }));
      }
      const exceptions = [...others, input.exception].sort((a, b) => a.localDate.localeCompare(b.localDate));
      const saved = ctx.tx.repo(calendarRepo).put(
        cal.id,
        { ...cal, exceptions, revision: owned.value.revision + 1, updatedAt: ctx.clock.iso() },
        { expectedRevision: owned.value.revision },
      );
      if (!saved.ok) return saved;

      const flagged = flagAffectedHoldsInTx(ctx.tx, saved.value.data, ctx.clock.now(), false);
      if (!flagged.ok) return flagged;

      ctx.emit(availabilityChangedEvent, {
        aggregate: { type: 'availability_calendar', id: cal.id },
        revision: saved.value.revision,
        payload: {
          calendarId: cal.id,
          providerId: cal.providerId,
          revision: saved.value.revision,
          reason: 'exception',
          affectedHoldIds: flagged.value,
        },
      });
      return ok({ calendarId: cal.id, revision: saved.value.revision, affectedHoldIds: flagged.value });
    },
  });

  // 3. services.calendar.remove_exception
  const removeException = defineCommand({
    name: 'services.calendar.remove_exception',
    module: AVAILABILITY_MODULE,
    capability: 'services.calendar.set_rules',
    idempotent: true,
    input: removeExceptionInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const owned = requireOwnedCalendar(ctx.tx, input.calendarId);
      if (!owned.ok) return owned;
      if (owned.value.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: owned.value.revision } }));
      }
      const cal = owned.value.data;
      const remaining = cal.exceptions.filter((e) => e.localDate !== input.localDate);
      if (remaining.length === cal.exceptions.length) return err(appError('NOT_FOUND'));

      const swept = sweepExpiredHolds(ctx, cal.id);
      if (!swept.ok) return swept;

      const saved = ctx.tx.repo(calendarRepo).put(
        cal.id,
        { ...cal, exceptions: remaining, revision: owned.value.revision + 1, updatedAt: ctx.clock.iso() },
        { expectedRevision: owned.value.revision },
      );
      if (!saved.ok) return saved;

      const flagged = flagAffectedHoldsInTx(ctx.tx, saved.value.data, ctx.clock.now(), false);
      if (!flagged.ok) return flagged;

      ctx.emit(availabilityChangedEvent, {
        aggregate: { type: 'availability_calendar', id: cal.id },
        revision: saved.value.revision,
        payload: {
          calendarId: cal.id,
          providerId: cal.providerId,
          revision: saved.value.revision,
          reason: 'exception',
          affectedHoldIds: flagged.value,
        },
      });
      return ok({ calendarId: cal.id, revision: saved.value.revision, affectedHoldIds: flagged.value });
    },
  });

  // 4. services.calendar.publish_summary
  const publishSummary = defineCommand({
    name: 'services.calendar.publish_summary',
    module: AVAILABILITY_MODULE,
    capability: 'services.calendar.publish_summary',
    idempotent: true,
    deliveryEligible: true,
    input: publishSummaryInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      if (!input.prv6Acknowledged) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'prv6_not_acknowledged' } }));
      }
      const owned = requireOwnedCalendar(ctx.tx, input.calendarId);
      if (!owned.ok) return owned;
      return publishSummaryForCalendar(ctx, owned.value, {
        ...(input.offeringId ? { offeringId: input.offeringId } : {}),
        destinations: input.destinations,
        granularity: input.granularity,
      });
    },
  });

  // 5. services.slot.hold
  const slotHold = defineCommand({
    name: 'services.slot.hold',
    module: AVAILABILITY_MODULE,
    capability: 'services.slot.hold',
    idempotent: true,
    input: slotHoldInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const owned = requireOwnedCalendar(ctx.tx, input.calendarId);
      if (!owned.ok) return owned;
      const held = holdSlotInTx(ctx, input, blocks);
      return held.ok ? ok({ holdId: held.value.holdId, expiresAt: held.value.expiresAt }) : held;
    },
  });

  // 6. services.slot.extend
  const slotExtend = defineCommand({
    name: 'services.slot.extend',
    module: AVAILABILITY_MODULE,
    capability: 'services.slot.hold',
    idempotent: true,
    input: slotExtendInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const found = requireOwnedHold(ctx.tx, input.holdId);
      if (!found.ok) return found;
      return extendHoldInTx(ctx, input);
    },
  });

  // 7. services.slot.reconfirm
  const slotReconfirm = defineCommand({
    name: 'services.slot.reconfirm',
    module: AVAILABILITY_MODULE,
    capability: 'services.slot.hold',
    idempotent: true,
    input: slotReconfirmInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const found = requireOwnedHold(ctx.tx, input.holdId);
      if (!found.ok) return found;
      const row = found.value.hold;
      const cal = found.value.calendar.data;
      const h = row.data;
      if (h.status !== 'held') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      if (Date.parse(h.expiresAt) <= nowMs) {
        return err(availabilityErrors.make('SERVICES_SLOT_UNAVAILABLE', { params: { reason: 'expired' } }));
      }

      const startMs = Date.parse(h.startUtc);
      const endMs = Date.parse(h.endUtc);
      const durationMinutes = Math.round((endMs - startMs) / MINUTE_MS);

      for (const other of calendarHolds(ctx.tx, cal.id)) {
        if (other.id === row.id || !isHoldActiveAt(other.data, nowMs)) continue;
        if (
          intervalsOverlapWithBuffers(
            startMs,
            endMs,
            Date.parse(other.data.startUtc),
            Date.parse(other.data.endUtc),
            cal.bufferBeforeMinutes,
            cal.bufferAfterMinutes,
          )
        ) {
          return err(availabilityErrors.make('SERVICES_SLOT_UNAVAILABLE', { params: { reason: 'overlap' } }));
        }
      }

      const stillGenerated = isGeneratedSlot({
        timeZone: cal.timeZone,
        weeklyRules: cal.weeklyRules,
        exceptions: cal.exceptions,
        startUtcMs: startMs,
        durationMinutes,
      });
      const kept = !stillGenerated;
      const saved = ctx.tx.repo(slotHoldRepo).put(
        row.id,
        {
          ...h,
          needsReconfirmation: false,
          kept,
          localWallStart: formatUtcInZone(startMs, cal.timeZone).startLocal,
          revision: row.revision + 1,
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;

      ctx.emit(slotHeldEvent, {
        aggregate: { type: 'slot_hold', id: row.id },
        revision: saved.value.revision,
        payload: {
          holdId: row.id,
          calendarId: h.calendarId,
          ...(h.quoteId ? { quoteId: h.quoteId } : {}),
          holderId: h.holderId,
          startUtc: h.startUtc,
          endUtc: h.endUtc,
          expiresAt: h.expiresAt,
          ...(h.reholdOf ? { reholdOf: h.reholdOf } : {}),
          needsReconfirmation: false,
        },
      });
      return ok({ holdId: row.id, revision: saved.value.revision, needsReconfirmation: false as const, kept });
    },
  });

  // 8. services.slot.release
  const slotRelease = defineCommand({
    name: 'services.slot.release',
    module: AVAILABILITY_MODULE,
    capability: 'services.slot.hold',
    idempotent: true,
    input: slotReleaseInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const found = requireOwnedHold(ctx.tx, input.holdId);
      if (!found.ok) return found;
      return releaseHoldInTx(ctx, {
        holdId: input.holdId,
        expectedRevision: input.expectedRevision,
        reason: input.reason ?? 'provider_released',
      });
    },
  });

  // 9. services.slot.commit
  const slotCommit = defineCommand({
    name: 'services.slot.commit',
    module: AVAILABILITY_MODULE,
    capability: 'services.slot.hold',
    idempotent: true,
    input: slotCommitInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const found = requireOwnedHold(ctx.tx, input.holdId);
      if (!found.ok) return found;
      return commitHoldInTx(ctx, input);
    },
  });

  // 10. services.calendar.list_slots
  const listSlots = defineQuery({
    name: 'services.calendar.list_slots',
    module: AVAILABILITY_MODULE,
    capability: 'services.calendar.read_own',
    input: listSlotsInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const owned = requireOwnedCalendar(ctx.tx, input.calendarId);
      if (!owned.ok) return owned;
      if (input.durationMinutes % 15 !== 0) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'durationMinutes', code: 'INVALID_DURATION' }] }));
      }
      const span = diffDaysBetweenDates(input.fromDate, input.toDate);
      if (span === null || span < 0 || span > MAX_LIST_SLOTS_DAYS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'toDate', code: 'RANGE_OUT_OF_BOUNDS' }] }));
      }

      const cal = owned.value.data;
      const nowMs = ctx.clock.now();
      const generated = expandSlotsForRange({
        timeZone: cal.timeZone,
        weeklyRules: cal.weeklyRules,
        exceptions: cal.exceptions,
        fromDate: input.fromDate,
        toDate: input.toDate,
        durationMinutes: input.durationMinutes,
        maxSlots: MAX_LIST_SLOTS,
      });

      const activeHolds = calendarHolds(ctx.tx, cal.id)
        .map((r) => r.data)
        .filter((h) => isHoldActiveAt(h, nowMs));

      const slots = generated.map((slot) => {
        let state: 'free' | 'held' | 'committed' = 'free';
        for (const h of activeHolds) {
          if (
            intervalsOverlapWithBuffers(
              slot.startUtcMs,
              slot.endUtcMs,
              Date.parse(h.startUtc),
              Date.parse(h.endUtc),
              cal.bufferBeforeMinutes,
              cal.bufferAfterMinutes,
            )
          ) {
            if (h.status === 'committed') {
              state = 'committed';
              break;
            }
            state = 'held';
          }
        }
        return {
          startUtc: slot.startUtc,
          endUtc: slot.endUtc,
          startLocal: slot.startLocal,
          utcOffsetMinutes: slot.utcOffsetMinutes,
          state,
        };
      });

      return ok({ slots });
    },
  });

  // 11. services.calendar.get
  const getCalendar = defineQuery({
    name: 'services.calendar.get',
    module: AVAILABILITY_MODULE,
    capability: 'services.calendar.read_own',
    input: getCalendarInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const owned = requireOwnedCalendar(ctx.tx, input.calendarId);
      if (!owned.ok) return owned;
      const nowMs = ctx.clock.now();
      const holdsNeedingReconfirmation = calendarHolds(ctx.tx, owned.value.id)
        .map((r) => r.data)
        .filter((h) => h.status === 'held' && Date.parse(h.expiresAt) > nowMs && h.needsReconfirmation);
      return ok({ calendar: owned.value.data, holdsNeedingReconfirmation });
    },
  });

  // Subscribers (6 consumed events)
  const onQuoteDeclined = defineSubscriber({
    name: 'services.availability_quote_declined',
    module: AVAILABILITY_MODULE,
    events: [availabilityQuoteDeclinedView],
    handler(ctx, env) {
      const quoteId = env.payload.quoteId;
      if (!quoteId) return ok(undefined);
      const localCtx = asLocalCommandContext(ctx, me);
      const holds = allRows((cursor) =>
        ctx.tx.repo(slotHoldRepo).query({ where: { quote: quoteId }, limit: 500, ...(cursor ? { cursor } : {}) }),
      );
      const mappedReason: SlotHoldReleaseReason =
        env.payload.reason === 'superseded'
          ? 'superseded'
          : env.payload.reason === 'request_cancelled'
            ? 'request_cancelled'
            : env.payload.reason === 'offering_withdrawn'
              ? 'offering_withdrawn'
              : env.payload.reason === 'blocked'
                ? 'blocked'
                : env.payload.reason === 'provider_request'
                  ? 'quote_withdrawn'
                  : 'quote_declined';
      for (const row of holds) {
        if (row.data.status !== 'held') continue;
        const released = releaseHoldInTx(localCtx, { holdId: row.id, reason: mappedReason });
        if (!released.ok && released.error.code !== 'CONFLICT_STATE') return released;
      }
      return ok(undefined);
    },
  });

  const onQuoteExpired = defineSubscriber({
    name: 'services.availability_quote_expired',
    module: AVAILABILITY_MODULE,
    events: [availabilityQuoteExpiredView],
    handler(ctx, env) {
      const localCtx = asLocalCommandContext(ctx, me);
      const holds = allRows((cursor) =>
        ctx.tx.repo(slotHoldRepo).query({ where: { quote: env.payload.quoteId }, limit: 500, ...(cursor ? { cursor } : {}) }),
      );
      for (const row of holds) {
        if (row.data.status !== 'held') continue;
        const released = releaseHoldInTx(localCtx, { holdId: row.id, reason: 'quote_expired' });
        if (!released.ok && released.error.code !== 'CONFLICT_STATE') return released;
      }
      return ok(undefined);
    },
  });

  const onBookingCancelled = defineSubscriber({
    name: 'services.availability_booking_cancelled',
    module: AVAILABILITY_MODULE,
    events: [availabilityBookingCancelledView],
    handler(ctx, env) {
      const localCtx = asLocalCommandContext(ctx, me);
      const targets: StoredRecord<SlotHold>[] = [];
      if (env.payload.slotHoldId) {
        const direct = ctx.tx.repo(slotHoldRepo).get(env.payload.slotHoldId);
        if (direct) targets.push(direct);
      } else if (env.payload.quoteId) {
        targets.push(
          ...allRows((cursor) =>
            ctx.tx.repo(slotHoldRepo).query({
              where: { quote: env.payload.quoteId! },
              limit: 500,
              ...(cursor ? { cursor } : {}),
            }),
          ),
        );
      }
      for (const row of targets) {
        if (row.data.status !== 'held' && row.data.status !== 'committed') continue;
        const released = releaseHoldInTx(localCtx, {
          holdId: row.id,
          reason: 'booking_cancelled',
          allowCommitted: true,
        });
        if (!released.ok && released.error.code !== 'CONFLICT_STATE') return released;
      }
      return ok(undefined);
    },
  });

  const onBlockAdded = defineSubscriber({
    name: 'services.availability_block_added',
    module: AVAILABILITY_MODULE,
    events: [availabilityBlockAddedView],
    handler(ctx, env) {
      const localCtx = asLocalCommandContext(ctx, me);
      const holds = allRows((cursor) =>
        ctx.tx.repo(slotHoldRepo).query({
          where: { holder: env.payload.blockedDid },
          limit: 500,
          ...(cursor ? { cursor } : {}),
        }),
      );
      for (const row of holds) {
        // Only held holds are released on block; committed holds stay until booking cancels.
        if (row.data.status !== 'held') continue;
        const released = releaseHoldInTx(localCtx, { holdId: row.id, reason: 'blocked' });
        if (!released.ok && released.error.code !== 'CONFLICT_STATE') return released;
      }
      return ok(undefined);
    },
  });

  const onDeviceKeyRevoked = defineSubscriber({
    name: 'services.availability_key_revoked',
    module: AVAILABILITY_MODULE,
    events: [availabilityDeviceKeyRevokedView],
    handler(ctx, env) {
      const localCtx = asLocalCommandContext(ctx, me);
      const nowMs = ctx.clock.now();
      const calendars = allRows((cursor) =>
        ctx.tx.repo(calendarRepo).query({ where: { provider: me() }, limit: 500, ...(cursor ? { cursor } : {}) }),
      );
      for (const row of calendars) {
        const cal = row.data;
        if (!cal.summaryCid || !cal.summaryExpiresAt || Date.parse(cal.summaryExpiresAt) <= nowMs) continue;
        if (env.payload.keyId && cal.summarySignerKeyId && cal.summarySignerKeyId !== env.payload.keyId) continue;
        if (!cal.summaryDestinations || cal.summaryDestinations.length === 0) continue;
        const republished = publishSummaryForCalendar(localCtx, row, {
          ...(cal.offeringId ? { offeringId: cal.offeringId } : {}),
          destinations: cal.summaryDestinations,
          granularity: cal.summaryGranularity ?? 'slot',
        });
        if (!republished.ok) return republished;
      }
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'services.availability_deletion_completed',
    module: AVAILABILITY_MODULE,
    events: [availabilityDeletionCompletedView],
    handler(ctx, env) {
      const erasedDid = env.payload.did;
      const pseudonym = env.payload.pseudonym ?? `deleted:${env.payload.requestId ?? 'principal'}`;
      if (!erasedDid) return ok(undefined);
      const holds = allRows((cursor) =>
        ctx.tx.repo(slotHoldRepo).query({ where: { holder: erasedDid }, limit: 500, ...(cursor ? { cursor } : {}) }),
      );
      for (const row of holds) {
        const saved = ctx.tx.repo(slotHoldRepo).put(
          row.id,
          { ...row.data, holderId: pseudonym, revision: row.revision + 1 },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const all: readonly AnyDefinition[] = [
    setRules,
    addException,
    removeException,
    publishSummary,
    slotHold,
    slotExtend,
    slotReconfirm,
    slotRelease,
    slotCommit,
    listSlots,
    getCalendar,
    onQuoteDeclined,
    onQuoteExpired,
    onBookingCancelled,
    onBlockAdded,
    onDeviceKeyRevoked,
    onDeletionCompleted,
  ];

  return {
    setRules,
    addException,
    removeException,
    publishSummary,
    slotHold,
    slotExtend,
    slotReconfirm,
    slotRelease,
    slotCommit,
    listSlots,
    getCalendar,
    onQuoteDeclined,
    onQuoteExpired,
    onBookingCancelled,
    onBlockAdded,
    onDeviceKeyRevoked,
    onDeletionCompleted,
    all,
  };
}
