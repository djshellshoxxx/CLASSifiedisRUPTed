// F13.S02.M02 (PS-105) Quiet-hours schedule: up to four weekly windows in an IANA time zone with DST-correct pure
// evaluation, rule-equivalent canonical time zone mirroring to consented relays, and per-device mirror chains.
import {
  appError, canonicalJson, decodableDid, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo,
  defineSubscriber, err, ok, timestamp, z,
  type AppError, type CommandContext, type ConsumerContext, type QueryContext, type ReadScope, type Result,
  type SignedEnvelope, type StoredRecord,
} from '@classrup/kernel';
import { iso } from '../../shared.ts';
import { consentRepo, hasActiveConsent, optedIn, optedOut, type VerifiedStatement } from '../opt/index.ts';

export const MODULE = 'F13.S02.M02';
export const QUIET_HOURS_MIRROR_STATEMENT = 'classrup.notify.quiet_hours_mirror/v1';
export const TZDATA_VERSION = '2026b';
export const MAX_WINDOWS = 4;
export const MIN_WINDOW_MINUTES = 15;
export const MAX_WINDOW_MINUTES = 12 * 60;
export const MAX_CHANGES_PER_DAY = 30;
export const MAX_MIRRORS_PER_HOUR = 30;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTES_PER_DAY = 1_440;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;
const HH_MM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const IANA_TZ_SHAPE_RE = /^(?:UTC|[A-Za-z][A-Za-z0-9_+-]{1,31}(?:\/[A-Za-z0-9_+-]{1,32}){1,2})$/;

export const hoursErrors = defineErrors({
  NOTIFY_QUIET_TZ_UNKNOWN: { status: 422, retryable: false },
  NOTIFY_QUIET_WINDOW_INVALID: { status: 422, retryable: false },
});

/**
 * Rule-equivalence canonical zone map (2020..2100 identical offsets/transitions, >= L1 region coverage)
 * so relays never learn a micro-municipality time zone (F13.S02.M02 T05/T16).
 */
export const CANONICAL_ZONE_MAP: Readonly<Record<string, string>> = Object.freeze({
  'Europe/Busingen': 'Europe/Zurich',
  'Europe/Vaduz': 'Europe/Zurich',
  'Europe/Vatican': 'Europe/Rome',
  'Europe/San_Marino': 'Europe/Rome',
  'Europe/Guernsey': 'Europe/London',
  'Europe/Jersey': 'Europe/London',
  'Europe/Isle_of_Man': 'Europe/London',
  'Europe/Mariehamn': 'Europe/Helsinki',
  'Europe/Bratislava': 'Europe/Prague',
  'Europe/Ljubljana': 'Europe/Belgrade',
  'Europe/Podgorica': 'Europe/Belgrade',
  'Europe/Sarajevo': 'Europe/Belgrade',
  'Europe/Skopje': 'Europe/Belgrade',
  'Europe/Zagreb': 'Europe/Belgrade',
  'Europe/Monaco': 'Europe/Paris',
  'Europe/Luxembourg': 'Europe/Brussels',
  'America/Indiana/Tell_City': 'America/Chicago',
  'America/Indiana/Knox': 'America/Chicago',
  'America/Menominee': 'America/Chicago',
  'America/North_Dakota/Center': 'America/Chicago',
  'America/North_Dakota/New_Salem': 'America/Chicago',
  'America/North_Dakota/Beulah': 'America/Chicago',
  'America/Detroit': 'America/New_York',
  'America/Indiana/Indianapolis': 'America/New_York',
  'America/Indiana/Marengo': 'America/New_York',
  'America/Indiana/Petersburg': 'America/New_York',
  'America/Indiana/Vevay': 'America/New_York',
  'America/Indiana/Vincennes': 'America/New_York',
  'America/Indiana/Winamac': 'America/New_York',
  'America/Kentucky/Louisville': 'America/New_York',
  'America/Kentucky/Monticello': 'America/New_York',
  'America/Montreal': 'America/Toronto',
  'Asia/Calcutta': 'Asia/Kolkata',
  'US/Eastern': 'America/New_York',
  'US/Central': 'America/Chicago',
  'US/Mountain': 'America/Denver',
  'US/Pacific': 'America/Los_Angeles',
  'Etc/UTC': 'UTC',
  'Etc/GMT': 'UTC',
});

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    dtfCache.set(timeZone, fmt);
  }
  return fmt;
}

/** Returns true when `timeZone` is a recognized IANA time zone identifier (rejects unknown zones and bare offsets). */
export function isValidTimeZone(timeZone: string): boolean {
  if (!IANA_TZ_SHAPE_RE.test(timeZone)) return false;
  if (timeZone.startsWith('Etc/GMT+') || timeZone.startsWith('Etc/GMT-')) return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** Maps a valid IANA time zone to its rule-equivalent canonical zone (at least L1 region coverage). */
export function resolveCanonicalTimeZone(timeZone: string): string | undefined {
  if (!isValidTimeZone(timeZone)) return undefined;
  const direct = CANONICAL_ZONE_MAP[timeZone];
  if (direct) return direct;
  const resolved = formatterFor(timeZone).resolvedOptions().timeZone;
  return CANONICAL_ZONE_MAP[resolved] ?? resolved;
}

/** Returns true when `timeZone` is already the canonical zone of its rule-equivalence class. */
export function isCanonicalTimeZone(timeZone: string): boolean {
  const canonical = resolveCanonicalTimeZone(timeZone);
  return canonical !== undefined && canonical === timeZone;
}

export const quietWindowSchema = z.strictObject({
  days: z.array(z.int().min(1).max(7)).min(1).max(7).refine(ds => new Set(ds).size === ds.length, { message: 'duplicate days' }),
  start: z.string().regex(HH_MM_RE),
  end: z.string().regex(HH_MM_RE),
});
export type QuietWindow = z.output<typeof quietWindowSchema>;

const mirrorStateEntrySchema = z.strictObject({
  relayId: z.string().min(1).max(253),
  cid: z.string().min(1).max(200),
  syncState: z.enum(['prepared', 'transport_acknowledged', 'peer_accepted', 'stale', 'conflict']),
  effectiveDeviceKeyId: z.string().max(256).optional(),
});

const vaultScheduleSchema = z.strictObject({
  id: z.string().min(1).max(64),
  userDid: decodableDid(),
  enabled: z.boolean(),
  timeZone: z.string().min(1).max(80),
  windows: z.array(quietWindowSchema).max(MAX_WINDOWS),
  tzdataVersion: z.string().min(1).max(32),
  mirrorSeq: z.int().min(0),
  mirrorHeadCid: z.string().min(1).max(200).optional(),
  mirrorStates: z.array(mirrorStateEntrySchema).max(32),
  updatedAtClaim: timestamp(),
});
export type QuietHoursSchedule = z.output<typeof vaultScheduleSchema>;

const relayScheduleSchema = z.strictObject({
  userDid: decodableDid(),
  deviceKeyId: z.string().min(1).max(256),
  headSeq: z.int().min(1),
  headCid: z.string().min(1).max(200),
  enabled: z.boolean(),
  timeZone: z.string().min(1).max(80),
  windows: z.array(quietWindowSchema).max(MAX_WINDOWS),
  tzdataVersion: z.string().min(1).max(32),
  acceptedAt: timestamp(),
  revoked: z.boolean().optional(),
});
export type RelayQuietHoursMirror = z.output<typeof relayScheduleSchema>;

export const quietHoursMirrorStatementSchema = z.strictObject({
  relayId: z.string().min(1).max(253),
  enabled: z.boolean(),
  timeZone: z.string().min(1).max(80),
  windows: z.array(quietWindowSchema).max(MAX_WINDOWS),
  tzdataVersion: z.string().min(1).max(32),
});
export type QuietHoursMirrorStatement = z.output<typeof quietHoursMirrorStatementSchema>;

export const quietHoursRepo = defineRepo({ type: 'notify.quiet_hours', schema: vaultScheduleSchema, indexes: {
  owner: d => d.userDid,
} });
const chainKey = (userDid: string, deviceKeyId: string) => `${userDid}\u0001${deviceKeyId}`;
export const quietHoursRelayRepo = defineRepo({ type: 'notify.quiet_hours_relay', schema: relayScheduleSchema, indexes: {
  owner: d => d.userDid,
  deviceKey: d => d.deviceKeyId,
} });
export const quietHoursCounterRepo = defineRepo({ type: 'notify.quiet_hours_counter', schema: z.strictObject({ count: z.int().min(0) }), indexes: {} });

/** Never carries timeZone or windows (F13.S02.M02 privacy invariant). */
export const quietHoursChanged = defineEvent('notify.quiet_hours.changed', 1, 'P2', z.strictObject({
  userDid: z.string().max(512),
  enabled: z.boolean(),
  windowCount: z.int().min(0).max(MAX_WINDOWS),
  mirrorSeq: z.int().min(0).optional(),
  revision: z.int().min(1).optional(),
  side: z.enum(['vault', 'relay']),
}));
const keyRevokedEvent = defineEvent('security.key.revoked', 1, 'P2', z.looseObject({ keyId: z.string().min(1).max(256) }));

function parseHhMm(hhmm: string): number {
  const m = HH_MM_RE.exec(hhmm);
  if (!m) return -1;
  return Number.parseInt(m[1]!, 10) * 60 + Number.parseInt(m[2]!, 10);
}

/** Validates window lengths (15m..12h), non-equality, non-overlap across the 7-day cycle, and < 24h daily union (V03/V04). */
export function validateQuietWindows(windows: readonly QuietWindow[]): Result<void, AppError> {
  if (windows.length > MAX_WINDOWS) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'windows', code: 'TOO_MANY' }] }));
  const segments: Array<{ start: number; end: number }> = [];
  for (const w of windows) {
    const s = parseHhMm(w.start);
    const e = parseHhMm(w.end);
    if (s < 0 || e < 0) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'windows', code: 'INVALID_TIME' }] }));
    if (s === e) return err(hoursErrors.make('NOTIFY_QUIET_WINDOW_INVALID'));
    const duration = e > s ? e - s : (MINUTES_PER_DAY - s) + e;
    if (duration < MIN_WINDOW_MINUTES || duration > MAX_WINDOW_MINUTES) {
      return err(hoursErrors.make('NOTIFY_QUIET_WINDOW_INVALID'));
    }
    for (const day of w.days) {
      const absStart = (day - 1) * MINUTES_PER_DAY + s;
      const absEnd = absStart + duration;
      if (absEnd <= MINUTES_PER_WEEK) {
        segments.push({ start: absStart, end: absEnd });
      } else {
        segments.push({ start: absStart, end: MINUTES_PER_WEEK });
        segments.push({ start: 0, end: absEnd - MINUTES_PER_WEEK });
      }
    }
  }
  segments.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < segments.length; i++) {
    if (segments[i]!.start < segments[i - 1]!.end) {
      return err(hoursErrors.make('NOTIFY_QUIET_WINDOW_INVALID'));
    }
  }
  for (let d = 0; d < 7; d++) {
    const dayStart = d * MINUTES_PER_DAY;
    const dayEnd = dayStart + MINUTES_PER_DAY;
    let covered = 0;
    for (const seg of segments) {
      const lo = Math.max(seg.start, dayStart);
      const hi = Math.min(seg.end, dayEnd);
      if (hi > lo) covered += hi - lo;
    }
    if (covered >= MINUTES_PER_DAY) return err(hoursErrors.make('NOTIFY_QUIET_WINDOW_INVALID'));
  }
  return ok(undefined);
}

interface LocalDateTime { year: number; month: number; day: number; hour: number; minute: number; second: number }
function localParts(utcMs: number, timeZone: string): LocalDateTime {
  const parts = formatterFor(timeZone).formatToParts(new Date(utcMs));
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number.parseInt(p.value, 10);
    else if (p.type === 'month') month = Number.parseInt(p.value, 10);
    else if (p.type === 'day') day = Number.parseInt(p.value, 10);
    else if (p.type === 'hour') hour = Number.parseInt(p.value, 10) % 24;
    else if (p.type === 'minute') minute = Number.parseInt(p.value, 10);
    else if (p.type === 'second') second = Number.parseInt(p.value, 10);
  }
  return { year, month, day, hour, minute, second };
}

function tzOffsetMs(utcMs: number, timeZone: string): number {
  const p = localParts(utcMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncated = Math.floor(utcMs / 1000) * 1000;
  return asUtc - truncated;
}

/**
 * Resolves a local wall-clock date+time in `timeZone` to an exact UTC epoch ms:
 * - Normal time: exact instant.
 * - Fall-back repeated hour: earlier occurrence for `start`, later occurrence for `end`.
 * - Spring-forward non-existent gap: shifts forward by the gap length (`wallUtc - offBefore`).
 */
function resolveWallTime(year: number, month: number, day: number, hhmm: string, timeZone: string, kind: 'start' | 'end'): number {
  const mins = parseHhMm(hhmm);
  const hour = Math.floor(mins / 60);
  const minute = mins % 60;
  const wallUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  const guess = wallUtc - tzOffsetMs(wallUtc, timeZone);
  const offBefore = tzOffsetMs(guess - 3 * HOUR_MS, timeZone);
  const offAfter = tzOffsetMs(guess + 3 * HOUR_MS, timeZone);
  const candA = wallUtc - offBefore;
  const candB = wallUtc - offAfter;
  const matchesWall = (ms: number): boolean => {
    const p = localParts(ms, timeZone);
    return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
  };
  const matchA = matchesWall(candA);
  const matchB = candB !== candA && matchesWall(candB);
  if (matchA && matchB) return kind === 'start' ? Math.min(candA, candB) : Math.max(candA, candB);
  if (matchA) return candA;
  if (matchB) return candB;
  // Non-existent spring-forward gap: move forward by the exact gap length (offAfter - offBefore).
  return wallUtc - offBefore;
}

function addCalendarDays(year: number, month: number, day: number, delta: number): { year: number; month: number; day: number; isoDow: number } {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  const dow = d.getUTCDay();
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), isoDow: dow === 0 ? 7 : dow };
}

export interface EvaluatableSchedule {
  readonly enabled: boolean;
  readonly timeZone: string;
  readonly windows: readonly QuietWindow[];
}

export interface QuietEvaluation {
  readonly quiet: boolean;
  readonly quietEndsAt?: string;
  readonly nextQuietStartsAt?: string;
}

/** Pure, DST-correct evaluation of quiet hours at `atMs` (start inclusive, end exclusive). */
export function evaluateQuietHours(atMs: number, schedule: EvaluatableSchedule | null | undefined): QuietEvaluation {
  if (!schedule || !schedule.enabled || schedule.windows.length === 0 || !isValidTimeZone(schedule.timeZone)) {
    return { quiet: false };
  }
  const { year, month, day } = localParts(atMs, schedule.timeZone);
  const intervals: Array<{ start: number; end: number }> = [];
  for (let delta = -1; delta <= 8; delta++) {
    const cur = addCalendarDays(year, month, day, delta);
    for (const w of schedule.windows) {
      if (!w.days.includes(cur.isoDow)) continue;
      const startMs = resolveWallTime(cur.year, cur.month, cur.day, w.start, schedule.timeZone, 'start');
      const sMin = parseHhMm(w.start);
      const eMin = parseHhMm(w.end);
      const endDate = eMin > sMin ? cur : addCalendarDays(cur.year, cur.month, cur.day, 1);
      const endMs = resolveWallTime(endDate.year, endDate.month, endDate.day, w.end, schedule.timeZone, 'end');
      if (endMs > startMs) intervals.push({ start: startMs, end: endMs });
    }
  }
  if (intervals.length === 0) return { quiet: false };
  intervals.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [intervals[0]!];
  for (let i = 1; i < intervals.length; i++) {
    const prev = merged[merged.length - 1]!;
    const cur = intervals[i]!;
    if (cur.start <= prev.end) prev.end = Math.max(prev.end, cur.end);
    else merged.push({ start: cur.start, end: cur.end });
  }
  for (const iv of merged) {
    if (iv.start <= atMs && atMs < iv.end) return { quiet: true, quietEndsAt: iso(iv.end) };
  }
  const next = merged.find(iv => iv.start > atMs);
  return next ? { quiet: false, nextQuietStartsAt: iso(next.start) } : { quiet: false };
}

/** Pure boolean check: is `atMs` inside a quiet window of `schedule`? */
export function isQuiet(atMs: number, schedule: EvaluatableSchedule | null | undefined): boolean {
  return evaluateQuietHours(atMs, schedule).quiet;
}

/** Pure helper returning the RFC 3339 end timestamp of the active quiet window at `atMs`, or undefined if not quiet. */
export function nextQuietEnd(atMs: number, schedule: EvaluatableSchedule | null | undefined): string | undefined {
  return evaluateQuietHours(atMs, schedule).quietEndsAt;
}

/** Reads the vault's stored quiet-hours schedule, if any. */
export function getVaultSchedule(tx: ReadScope): StoredRecord<QuietHoursSchedule> | undefined {
  return tx.repo(quietHoursRepo).get('schedule');
}

/** Resolves the most recently accepted active-device mirror for `userDid` at a relay (null when none active). */
export function getEffectiveRelaySchedule(
  tx: ReadScope,
  userDid: string,
  isDeviceKeyActive?: (deviceKeyId: string) => boolean,
): StoredRecord<RelayQuietHoursMirror> | undefined {
  const page = tx.repo(quietHoursRelayRepo).query({ where: { owner: userDid }, limit: 100 });
  if (!page.ok) return undefined;
  let best: StoredRecord<RelayQuietHoursMirror> | undefined;
  for (const rec of page.value.items) {
    if (rec.data.revoked) continue;
    if (isDeviceKeyActive && !isDeviceKeyActive(rec.data.deviceKeyId)) continue;
    if (!best || Date.parse(rec.data.acceptedAt) > Date.parse(best.data.acceptedAt) ||
      (rec.data.acceptedAt === best.data.acceptedAt && rec.data.headCid > best.data.headCid)) {
      best = rec;
    }
  }
  return best;
}

export interface QuietHoursRelayOptions {
  readonly relayId: string;
  signAcceptance(payload: unknown): Promise<string>;
  /** Optional device key status check (F16.S02.M02). Defaults to active. */
  isDeviceKeyActive?(userDid: string, deviceKeyId: string): boolean;
  /** Resolves the signing device key ID from an envelope or actor. */
  deviceKeyIdOf?(envelope: unknown, actorId: string): string;
}

export interface QuietHoursOptions {
  localPrincipal(): string;
  signStatement(type: string, payload: unknown, seq: number, previousCid: string | null): Promise<SignedEnvelope>;
  verifyStatement(envelope: unknown): Promise<VerifiedStatement>;
  /** Optional explicit list of consented relayIds for vault mirroring; defaults to scanning consentRepo. */
  consentedRelays?(tx: ReadScope, userDid: string, nowMs: number): readonly string[];
  /** Present only in a relay process. */
  readonly relay?: QuietHoursRelayOptions;
}

type WriteCtx = Pick<CommandContext, 'tx' | 'emit' | 'clock' | 'ids'>;

function consumeBudget(ctx: WriteCtx, key: string, limit: number, windowMs: number): boolean {
  const repo = ctx.tx.repo(quietHoursCounterRepo);
  const id = `${key}/${Math.floor(ctx.clock.now() / windowMs)}`;
  const cur = repo.get(id);
  if ((cur?.data.count ?? 0) >= limit) return false;
  return repo.put(id, { count: (cur?.data.count ?? 0) + 1 }, { expectedRevision: cur?.revision ?? 0 }).ok;
}

function activeVaultRelays(tx: ReadScope, userDid: string, nowMs: number, override?: QuietHoursOptions['consentedRelays']): string[] {
  if (override) return [...new Set(override(tx, userDid, nowMs))];
  const page = tx.repo(consentRepo).query({ where: { owner: userDid }, limit: 500 });
  if (!page.ok) return [];
  const relays = new Set<string>();
  for (const r of page.value.items) {
    if (r.data.status === 'granted' && Date.parse(r.data.expiresAt) > nowMs) relays.add(r.data.relayId);
  }
  return [...relays];
}

export function quietHoursDefinitions(options: QuietHoursOptions) {
  const localActor = (ctx: Pick<CommandContext, 'actor'>) =>
    ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal() ? ctx.actor.id : undefined;

  async function queueMirrors(
    ctx: WriteCtx,
    principal: string,
    schedule: Pick<QuietHoursSchedule, 'enabled' | 'timeZone' | 'windows' | 'tzdataVersion'>,
    startSeq: number,
    prevCid: string | null,
    relays: readonly string[],
  ): Promise<Result<{ seq: number; headCid: string | undefined; states: QuietHoursSchedule['mirrorStates'] }, AppError>> {
    const canonicalTz = resolveCanonicalTimeZone(schedule.timeZone);
    if (!canonicalTz) return err(hoursErrors.make('NOTIFY_QUIET_TZ_UNKNOWN'));
    let seq = startSeq;
    let headCid: string | undefined = prevCid ?? undefined;
    const states: QuietHoursSchedule['mirrorStates'] = [];
    for (const relayId of relays) {
      const nextSeq = seq + 1;
      const payload: QuietHoursMirrorStatement = {
        relayId,
        enabled: schedule.enabled,
        timeZone: canonicalTz,
        windows: [...schedule.windows],
        tzdataVersion: schedule.tzdataVersion,
      };
      let envelope: SignedEnvelope;
      try {
        envelope = structuredClone(await options.signStatement(QUIET_HOURS_MIRROR_STATEMENT, payload, nextSeq, headCid ?? null));
        const verified = await options.verifyStatement(envelope);
        if (verified.author !== principal || verified.seq !== nextSeq || envelope['prev'] !== (headCid ?? null) ||
          verified.type !== QUIET_HOURS_MIRROR_STATEMENT || canonicalJson(verified.payload) !== canonicalJson(payload) ||
          verified.cid !== envelope.cid) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      seq = nextSeq;
      headCid = envelope.cid;
      ctx.tx.sync.enqueue(relayId, envelope);
      states.push({ relayId, cid: envelope.cid, syncState: 'prepared' });
    }
    return ok({ seq, headCid, states });
  }

  /** Vault command: saves the user's quiet-hours schedule, emits vault-local changed event, and queues canonical mirrors. */
  const set = defineCommand({
    name: 'notify.quiet_hours.set',
    module: MODULE,
    capability: 'notify.quiet_hours.set',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      enabled: z.boolean(),
      timeZone: z.string().min(1).max(80),
      windows: z.array(quietWindowSchema).max(MAX_WINDOWS),
      expectedRevision: z.int().min(1).optional(),
    }),
    async handler(ctx, input) {
      const principal = localActor(ctx);
      if (!principal) return err(appError('FORBIDDEN'));
      if (!isValidTimeZone(input.timeZone)) return err(hoursErrors.make('NOTIFY_QUIET_TZ_UNKNOWN'));
      const validWindows = validateQuietWindows(input.windows);
      if (!validWindows.ok) return validWindows;
      const repo = ctx.tx.repo(quietHoursRepo);
      const existing = repo.get('schedule');
      if (existing && input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
        const sameContent = existing.data.enabled === input.enabled && existing.data.timeZone === input.timeZone &&
          canonicalJson(existing.data.windows) === canonicalJson(input.windows);
        if (!sameContent) return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }
      if (existing && existing.data.enabled === input.enabled && existing.data.timeZone === input.timeZone &&
        canonicalJson(existing.data.windows) === canonicalJson(input.windows)) {
        const ev = evaluateQuietHours(ctx.clock.now(), existing.data);
        return ok({
          scheduleId: existing.data.id,
          revision: existing.revision,
          mirrorStates: existing.data.mirrorStates.map(m => ({ relayId: m.relayId, syncState: m.syncState })),
          currentlyQuiet: ev.quiet,
          ...(ev.quietEndsAt ? { quietEndsAt: ev.quietEndsAt } : {}),
        });
      }
      if (!consumeBudget(ctx, `set/${principal}`, MAX_CHANGES_PER_DAY, DAY_MS)) {
        return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      }
      const now = ctx.clock.now();
      const relays = activeVaultRelays(ctx.tx, principal, now, options.consentedRelays);
      const mirrored = await queueMirrors(
        ctx,
        principal,
        { enabled: input.enabled, timeZone: input.timeZone, windows: input.windows, tzdataVersion: TZDATA_VERSION },
        existing?.data.mirrorSeq ?? 0,
        existing?.data.mirrorHeadCid ?? null,
        relays,
      );
      if (!mirrored.ok) return mirrored;
      const scheduleId = existing?.data.id ?? ctx.ids.next();
      const data: QuietHoursSchedule = {
        id: scheduleId,
        userDid: principal,
        enabled: input.enabled,
        timeZone: input.timeZone,
        windows: [...input.windows],
        tzdataVersion: TZDATA_VERSION,
        mirrorSeq: mirrored.value.seq,
        ...(mirrored.value.headCid ? { mirrorHeadCid: mirrored.value.headCid } : {}),
        mirrorStates: mirrored.value.states,
        updatedAtClaim: iso(now),
      };
      const saved = repo.put('schedule', data, { expectedRevision: existing?.revision ?? 0 });
      if (!saved.ok) return saved;
      ctx.emit(quietHoursChanged, {
        aggregate: { type: 'quiet_hours', id: scheduleId },
        revision: saved.value.revision,
        payload: {
          userDid: principal,
          enabled: data.enabled,
          windowCount: data.windows.length,
          mirrorSeq: data.mirrorSeq,
          revision: saved.value.revision,
          side: 'vault',
        },
      });
      const ev = evaluateQuietHours(now, data);
      return ok({
        scheduleId,
        revision: saved.value.revision,
        mirrorStates: data.mirrorStates.map(m => ({ relayId: m.relayId, syncState: m.syncState })),
        currentlyQuiet: ev.quiet,
        ...(ev.quietEndsAt ? { quietEndsAt: ev.quietEndsAt } : {}),
      });
    },
  });

  /** Relay command: accepts a signed canonical-TZ quiet-hours mirror statement per device chain. */
  const mirror = defineCommand({
    name: 'notify.quiet_hours.mirror',
    module: MODULE,
    capability: 'notify.quiet_hours.mirror',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({ statement: z.unknown() }),
    async handler(ctx, input): Promise<Result<{
      outcome: 'applied' | 'stale';
      appliedCid: string;
      effectiveCid: string;
      effectiveDeviceKeyId: string;
      relayReceiptAt: string;
      acceptance?: { cid: string; sig: string };
    }, AppError>> {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      let verified: VerifiedStatement;
      const cloned = structuredClone(input.statement);
      try { verified = await options.verifyStatement(cloned); } catch { return err(appError('PRECONDITION_FAILED')); }
      if (verified.type !== QUIET_HOURS_MIRROR_STATEMENT) return err(appError('VALIDATION_FAILED'));
      const parsed = quietHoursMirrorStatementSchema.safeParse(verified.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const p = parsed.data;
      if (p.relayId !== relay.relayId) return err(appError('PRECONDITION_FAILED'));
      const deviceKeyId = relay.deviceKeyIdOf?.(cloned, ctx.actor.id) ?? `${verified.author}#default`;
      if (relay.isDeviceKeyActive && !relay.isDeviceKeyActive(verified.author, deviceKeyId)) {
        return err(appError('UNAUTHENTICATED'));
      }
      // V09: mirrored zone MUST already be canonical.
      if (!isCanonicalTimeZone(p.timeZone)) return err(hoursErrors.make('NOTIFY_QUIET_TZ_UNKNOWN'));
      const validWindows = validateQuietWindows(p.windows);
      if (!validWindows.ok) return validWindows;
      const now = ctx.clock.now();
      if (!hasActiveConsent(ctx.tx, verified.author, relay.relayId, undefined, now)) {
        return err(appError('PRECONDITION_FAILED'));
      }
      const repo = ctx.tx.repo(quietHoursRelayRepo);
      const key = chainKey(verified.author, deviceKeyId);
      const existing = repo.get(key);
      const envelopePrev = (cloned as Record<string, unknown>)['prev'] ?? null;
      const isKeyActive = relay.isDeviceKeyActive ? (dk: string) => relay.isDeviceKeyActive!(verified.author, dk) : undefined;
      const currentEffective = () => getEffectiveRelaySchedule(ctx.tx, verified.author, isKeyActive);

      if (existing) {
        if (verified.seq === existing.data.headSeq && verified.cid === existing.data.headCid) {
          const eff = currentEffective() ?? existing;
          return ok({
            outcome: 'stale' as const,
            appliedCid: existing.data.headCid,
            effectiveCid: eff.data.headCid,
            effectiveDeviceKeyId: eff.data.deviceKeyId,
            relayReceiptAt: existing.data.acceptedAt,
          });
        }
        if (verified.seq === existing.data.headSeq && verified.cid !== existing.data.headCid) {
          return err(appError('CONFLICT_STATE', { params: { currentCid: existing.data.headCid } }));
        }
        if (verified.seq < existing.data.headSeq) {
          const eff = currentEffective() ?? existing;
          return ok({
            outcome: 'stale' as const,
            appliedCid: existing.data.headCid,
            effectiveCid: eff.data.headCid,
            effectiveDeviceKeyId: eff.data.deviceKeyId,
            relayReceiptAt: existing.data.acceptedAt,
          });
        }
        if (envelopePrev !== null && envelopePrev !== existing.data.headCid) {
          return err(appError('CONFLICT_STATE', { params: { currentCid: existing.data.headCid } }));
        }
      }
      if (!consumeBudget(ctx, `mirror/${verified.author}`, MAX_MIRRORS_PER_HOUR, HOUR_MS)) {
        return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
      }
      const acceptedAt = iso(now);
      const prevEffCid = currentEffective()?.data.headCid;
      const nextData: RelayQuietHoursMirror = {
        userDid: verified.author,
        deviceKeyId,
        headSeq: verified.seq,
        headCid: verified.cid,
        enabled: p.enabled,
        timeZone: p.timeZone,
        windows: [...p.windows],
        tzdataVersion: p.tzdataVersion,
        acceptedAt,
      };
      const saved = repo.put(key, nextData, { expectedRevision: existing?.revision ?? 0 });
      if (!saved.ok) return saved;
      const eff = currentEffective() ?? saved.value;
      if (eff.data.headCid !== prevEffCid) {
        ctx.emit(quietHoursChanged, {
          aggregate: { type: 'quiet_hours', id: verified.author },
          revision: saved.value.revision,
          payload: {
            userDid: verified.author,
            enabled: eff.data.enabled,
            windowCount: eff.data.windows.length,
            mirrorSeq: eff.data.headSeq,
            side: 'relay',
          },
        });
      }
      const sig = await relay.signAcceptance({ cid: verified.cid, userDid: verified.author, relayId: relay.relayId, acceptedAt });
      return ok({
        outcome: 'applied' as const,
        appliedCid: verified.cid,
        effectiveCid: eff.data.headCid,
        effectiveDeviceKeyId: eff.data.deviceKeyId,
        relayReceiptAt: acceptedAt,
        acceptance: { cid: verified.cid, sig },
      });
    },
  });

  /** Vault query: reads the local quiet-hours schedule and current quiet status. */
  const get = defineQuery({
    name: 'notify.quiet_hours.get',
    module: MODULE,
    capability: 'notify.quiet_hours.read_own',
    input: z.strictObject({}),
    handler(ctx: QueryContext): Result<{
      schedule: (QuietHoursSchedule & { revision: number }) | null;
      currentlyQuiet: boolean;
      quietEndsAt?: string;
    }, AppError> {
      if (ctx.actor.kind !== 'user' || ctx.actor.id !== options.localPrincipal()) return err(appError('FORBIDDEN'));
      const rec = ctx.tx.repo(quietHoursRepo).get('schedule');
      if (!rec) return ok({ schedule: null, currentlyQuiet: false });
      const ev = evaluateQuietHours(ctx.clock.now(), rec.data);
      return ok({
        schedule: { ...rec.data, revision: rec.revision },
        currentlyQuiet: ev.quiet,
        ...(ev.quietEndsAt ? { quietEndsAt: ev.quietEndsAt } : {}),
      });
    },
  });

  /** Relay query: reads the authenticated user's mirrored chains and effective schedule reference. */
  const getMirror = defineQuery({
    name: 'notify.quiet_hours.get_mirror',
    module: MODULE,
    capability: 'notify.quiet_hours.read_mirror',
    surface: 'relay',
    input: z.strictObject({}),
    handler(ctx: QueryContext) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const userId = ctx.actor.id;
      const page = ctx.tx.repo(quietHoursRelayRepo).query({ where: { owner: userId }, limit: 100 });
      if (!page.ok) return page;
      const isKeyActive = relay.isDeviceKeyActive ? (dk: string) => relay.isDeviceKeyActive!(userId, dk) : undefined;
      const eff = getEffectiveRelaySchedule(ctx.tx, userId, isKeyActive);
      return ok({
        ...(eff ? { effectiveCid: eff.data.headCid, effectiveDeviceKeyId: eff.data.deviceKeyId, acceptedAt: eff.data.acceptedAt } : {}),
        chains: page.value.items
          .filter(r => !r.data.revoked)
          .map(r => ({ deviceKeyId: r.data.deviceKeyId, headSeq: r.data.headSeq, headCid: r.data.headCid })),
      });
    },
  });

  /** Pure evaluation query usable in both vault and relay (and directly via evaluateQuietHours). */
  const evaluate = defineQuery({
    name: 'notify.quiet_hours.evaluate',
    module: MODULE,
    capability: 'notify.quiet_hours.evaluate',
    input: z.strictObject({
      at: timestamp(),
      schedule: z.strictObject({
        enabled: z.boolean(),
        timeZone: z.string().min(1).max(80),
        windows: z.array(quietWindowSchema).max(MAX_WINDOWS),
      }),
    }),
    handler(_ctx, input) {
      if (!isValidTimeZone(input.schedule.timeZone)) return err(hoursErrors.make('NOTIFY_QUIET_TZ_UNKNOWN'));
      const valid = validateQuietWindows(input.schedule.windows);
      if (!valid.ok) return valid;
      const atMs = Date.parse(input.at);
      if (!Number.isFinite(atMs)) return err(appError('VALIDATION_FAILED'));
      return ok(evaluateQuietHours(atMs, input.schedule));
    },
  });

  /** Vault subscriber: mirrors the current schedule to a newly consented relay. */
  const onOptedIn = defineSubscriber({
    name: 'notify.quiet_hours_channel_opted_in',
    module: MODULE,
    events: [optedIn],
    deliveryEligible: true,
    async handler(ctx: ConsumerContext, env) {
      if (options.relay) return ok(undefined);
      const principal = options.localPrincipal();
      if (env.payload.userDid !== principal) return ok(undefined);
      const existing = ctx.tx.repo(quietHoursRepo).get('schedule');
      if (!existing) return ok(undefined);
      const mirrored = await queueMirrors(ctx, principal, existing.data, existing.data.mirrorSeq, existing.data.mirrorHeadCid ?? null, [env.payload.relayId]);
      if (!mirrored.ok) return mirrored;
      const states = [
        ...existing.data.mirrorStates.filter(s => s.relayId !== env.payload.relayId),
        ...mirrored.value.states,
      ];
      const saved = ctx.tx.repo(quietHoursRepo).put('schedule', {
        ...existing.data,
        mirrorSeq: mirrored.value.seq,
        ...(mirrored.value.headCid ? { mirrorHeadCid: mirrored.value.headCid } : {}),
        mirrorStates: states,
      }, { expectedRevision: existing.revision });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  /** Relay subscriber: removes user mirror rows when no active consent remains at this relay. */
  const onOptedOut = defineSubscriber({
    name: 'notify.quiet_hours_channel_opted_out',
    module: MODULE,
    events: [optedOut],
    handler(ctx: ConsumerContext, env) {
      const relay = options.relay;
      if (!relay || env.payload.relayId !== relay.relayId) return ok(undefined);
      if (hasActiveConsent(ctx.tx, env.payload.userDid, relay.relayId, undefined, ctx.clock.now())) return ok(undefined);
      const repo = ctx.tx.repo(quietHoursRelayRepo);
      const page = repo.query({ where: { owner: env.payload.userDid }, limit: 100 });
      if (!page.ok) return page;
      let removed = 0;
      for (const rec of page.value.items) {
        const res = repo.remove(rec.id, { expectedRevision: rec.revision });
        if (!res.ok) return res;
        removed++;
      }
      if (removed > 0) {
        ctx.emit(quietHoursChanged, {
          aggregate: { type: 'quiet_hours', id: env.payload.userDid },
          revision: 1,
          payload: { userDid: env.payload.userDid, enabled: false, windowCount: 0, side: 'relay' },
        });
      }
      return ok(undefined);
    },
  });

  /** Relay subscriber: retires mirror chains signed by a revoked device key. */
  const onKeyRevoked = defineSubscriber({
    name: 'notify.quiet_hours_key_revoked',
    module: MODULE,
    events: [keyRevokedEvent],
    handler(ctx: ConsumerContext, env) {
      const relay = options.relay;
      if (!relay) return ok(undefined);
      const repo = ctx.tx.repo(quietHoursRelayRepo);
      const page = repo.query({ where: { deviceKey: env.payload.keyId }, limit: 100 });
      if (!page.ok) return page;
      const affectedUsers = new Set<string>();
      for (const rec of page.value.items) {
        if (rec.data.revoked) continue;
        const saved = repo.put(rec.id, { ...rec.data, revoked: true }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        affectedUsers.add(rec.data.userDid);
      }
      for (const userDid of affectedUsers) {
        const eff = getEffectiveRelaySchedule(ctx.tx, userDid);
        ctx.emit(quietHoursChanged, {
          aggregate: { type: 'quiet_hours', id: userDid },
          revision: 1,
          payload: {
            userDid,
            enabled: eff?.data.enabled ?? false,
            windowCount: eff?.data.windows.length ?? 0,
            ...(eff ? { mirrorSeq: eff.data.headSeq } : {}),
            side: 'relay',
          },
        });
      }
      return ok(undefined);
    },
  });

  return {
    set, mirror, get, getMirror, evaluate, onOptedIn, onOptedOut, onKeyRevoked,
    all: [set, mirror, get, getMirror, evaluate, onOptedIn, onOptedOut, onKeyRevoked] as const,
  };
}
