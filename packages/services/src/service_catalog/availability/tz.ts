// Pure, isomorphic, DST-safe IANA timezone slot expansion (F03.S01.M02).
// Uses standard ECMAScript Intl.DateTimeFormat (no node:* imports, browser + Node 22 compatible).

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export const LOCAL_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface TimeWindow {
  readonly startLocal: string;
  readonly endLocal: string;
  readonly slotMinutes: number;
}

export interface WeeklyRuleInput extends TimeWindow {
  readonly isoWeekday: number;
}

export interface CalendarExceptionInput {
  readonly localDate: string;
  readonly kind: 'closed' | 'open_extra';
  readonly windows?: readonly TimeWindow[];
}

export interface GeneratedSlot {
  readonly startUtc: string;
  readonly endUtc: string;
  readonly startUtcMs: number;
  readonly endUtcMs: number;
  readonly startLocal: string;
  readonly utcOffsetMinutes: number;
}

let cachedZones: ReadonlySet<string> | undefined;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getSupportedZones(): ReadonlySet<string> {
  if (!cachedZones) {
    const zones = new Set<string>();
    const supportedValuesOf = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    if (typeof supportedValuesOf === 'function') {
      for (const z of supportedValuesOf('timeZone')) {
        zones.add(z);
      }
    }
    zones.add('UTC');
    zones.add('Etc/UTC');
    cachedZones = zones;
  }
  return cachedZones;
}

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/** Validates a canonical IANA timezone name present in the bundled runtime tzdb (V01). */
export function isCanonicalIanaTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.length === 0 || timeZone.length > 64) return false;
  if (!getSupportedZones().has(timeZone)) return false;
  try {
    const resolved = getFormatter(timeZone).resolvedOptions().timeZone;
    return resolved === timeZone || (timeZone === 'UTC' && (resolved === 'UTC' || resolved === 'Etc/UTC'));
  } catch {
    return false;
  }
}

export function parseLocalMinutes(hhmm: string): number | null {
  if (!LOCAL_TIME_RE.test(hhmm)) return null;
  const h = Number(hhmm.slice(0, 2));
  const m = Number(hhmm.slice(3, 5));
  return h * 60 + m;
}

export function parseLocalDate(yyyyMmDd: string): { readonly year: number; readonly month: number; readonly day: number } | null {
  if (!LOCAL_DATE_RE.test(yyyyMmDd)) return null;
  const year = Number(yyyyMmDd.slice(0, 4));
  const month = Number(yyyyMmDd.slice(5, 7));
  const day = Number(yyyyMmDd.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

export function formatDateParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function formatTimeParts(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function isoWeekdayOfDate(year: number, month: number, day: number): number {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

export function addDaysToLocalDate(yyyyMmDd: string, days: number): string | null {
  const parsed = parseLocalDate(yyyyMmDd);
  if (!parsed) return null;
  const next = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + days));
  return formatDateParts(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
}

export function diffDaysBetweenDates(fromDate: string, toDate: string): number | null {
  const a = parseLocalDate(fromDate);
  const b = parseLocalDate(toDate);
  if (!a || !b) return null;
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((msB - msA) / DAY_MS);
}

interface LocalDateTimeParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

export function utcMsToLocalParts(utcMs: number, timeZone: string): LocalDateTimeParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(utcMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
  }
  return { year, month, day, hour, minute, second };
}

export function utcOffsetMsAt(utcMs: number, timeZone: string): number {
  const p = utcMsToLocalParts(utcMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncatedSec = Math.floor(utcMs / 1000) * 1000;
  return asUtc - truncatedSec;
}

/**
 * Resolves a local wall-clock instant in `timeZone` to UTC epoch milliseconds:
 * - Spring-forward DST gaps (nonexistent local times) return `null` (skipped, never shifted).
 * - Fall-back DST folds (repeated local times) return the FIRST (earlier UTC) occurrence.
 */
export function resolveLocalWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): { readonly utcMs: number; readonly utcOffsetMinutes: number } | null {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  const probes = [
    wallAsUtc - 18 * HOUR_MS,
    wallAsUtc - 3 * HOUR_MS,
    wallAsUtc,
    wallAsUtc + 3 * HOUR_MS,
    wallAsUtc + 18 * HOUR_MS,
  ];
  const candidateSet = new Set<number>();
  for (const probe of probes) {
    const off1 = utcOffsetMsAt(probe, timeZone);
    const c1 = wallAsUtc - off1;
    candidateSet.add(c1);
    const off2 = utcOffsetMsAt(c1, timeZone);
    candidateSet.add(wallAsUtc - off2);
  }
  const matches: number[] = [];
  for (const cand of candidateSet) {
    const p = utcMsToLocalParts(cand, timeZone);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute &&
      p.second === 0
    ) {
      matches.push(cand);
    }
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => a - b);
  const firstUtcMs = matches[0]!;
  const offsetMinutes = Math.round(utcOffsetMsAt(firstUtcMs, timeZone) / MINUTE_MS);
  return { utcMs: firstUtcMs, utcOffsetMinutes: offsetMinutes };
}

/** Formats a UTC instant into local wall-clock YYYY-MM-DDTHH:mm and offset in `timeZone`. */
export function formatUtcInZone(utcMs: number, timeZone: string): {
  readonly localDate: string;
  readonly localTime: string;
  readonly startLocal: string;
  readonly utcOffsetMinutes: number;
} {
  const p = utcMsToLocalParts(utcMs, timeZone);
  const localDate = formatDateParts(p.year, p.month, p.day);
  const localTime = formatTimeParts(p.hour, p.minute);
  const utcOffsetMinutes = Math.round(utcOffsetMsAt(utcMs, timeZone) / MINUTE_MS);
  return {
    localDate,
    localTime,
    startLocal: `${localDate}T${localTime}`,
    utcOffsetMinutes,
  };
}

/** Validates windows on a single day: valid HH:mm, start < end, multiple of slotMinutes, no overlap. */
export function validateDayWindows(windows: readonly TimeWindow[]): boolean {
  const parsed: Array<{ start: number; end: number; slotMinutes: number }> = [];
  for (const w of windows) {
    if (!Number.isInteger(w.slotMinutes) || w.slotMinutes < 15 || w.slotMinutes > 240) return false;
    const start = parseLocalMinutes(w.startLocal);
    const end = parseLocalMinutes(w.endLocal);
    if (start === null || end === null || start >= end) return false;
    if ((end - start) % w.slotMinutes !== 0) return false;
    parsed.push({ start, end, slotMinutes: w.slotMinutes });
  }
  parsed.sort((a, b) => a.start - b.start);
  for (let i = 1; i < parsed.length; i += 1) {
    if (parsed[i]!.start < parsed[i - 1]!.end) return false;
  }
  return true;
}

/** Validates weeklyRules: 0..28 items, isoWeekday 1..7, non-overlapping per weekday, valid slot multiple. */
export function validateWeeklyRules(rules: readonly WeeklyRuleInput[]): boolean {
  if (rules.length > 28) return false;
  const byDay = new Map<number, TimeWindow[]>();
  for (const r of rules) {
    if (!Number.isInteger(r.isoWeekday) || r.isoWeekday < 1 || r.isoWeekday > 7) return false;
    const list = byDay.get(r.isoWeekday) ?? [];
    list.push(r);
    byDay.set(r.isoWeekday, list);
  }
  for (const windows of byDay.values()) {
    if (!validateDayWindows(windows)) return false;
  }
  return true;
}

/**
 * Expands weekly rules + exceptions into strictly ordered, unique, DST-safe UTC slots
 * for every local date in `[fromDate, toDate]` inclusive.
 */
export function expandSlotsForRange(params: {
  readonly timeZone: string;
  readonly weeklyRules: readonly WeeklyRuleInput[];
  readonly exceptions: readonly CalendarExceptionInput[];
  readonly fromDate: string;
  readonly toDate: string;
  readonly durationMinutes?: number;
  readonly maxSlots?: number;
}): GeneratedSlot[] {
  const days = diffDaysBetweenDates(params.fromDate, params.toDate);
  if (days === null || days < 0) return [];

  const exceptionByDate = new Map<string, CalendarExceptionInput>();
  for (const ex of params.exceptions) {
    exceptionByDate.set(ex.localDate, ex);
  }
  const rulesByDay = new Map<number, TimeWindow[]>();
  for (const r of params.weeklyRules) {
    const list = rulesByDay.get(r.isoWeekday) ?? [];
    list.push(r);
    rulesByDay.set(r.isoWeekday, list);
  }

  const seenStartUtc = new Set<number>();
  const slots: GeneratedSlot[] = [];
  const cap = params.maxSlots ?? 2000;

  for (let offset = 0; offset <= days; offset += 1) {
    const dateStr = addDaysToLocalDate(params.fromDate, offset);
    if (!dateStr) continue;
    const parts = parseLocalDate(dateStr);
    if (!parts) continue;
    const ex = exceptionByDate.get(dateStr);
    if (ex?.kind === 'closed') continue;

    const weekday = isoWeekdayOfDate(parts.year, parts.month, parts.day);
    const dayWindows: TimeWindow[] = [...(rulesByDay.get(weekday) ?? [])];
    if (ex?.kind === 'open_extra' && ex.windows) {
      dayWindows.push(...ex.windows);
    }

    for (const w of dayWindows) {
      const startMin = parseLocalMinutes(w.startLocal);
      const endMin = parseLocalMinutes(w.endLocal);
      if (startMin === null || endMin === null || startMin >= endMin) continue;
      const dur = params.durationMinutes ?? w.slotMinutes;
      const step = w.slotMinutes;
      if (dur <= 0 || step <= 0) continue;

      for (let m = startMin; m + dur <= endMin; m += step) {
        const hour = Math.floor(m / 60);
        const minute = m % 60;
        const resolved = resolveLocalWallTimeToUtc(parts.year, parts.month, parts.day, hour, minute, params.timeZone);
        if (!resolved) continue; // DST spring-forward gap: skipped, never shifted.
        if (seenStartUtc.has(resolved.utcMs)) continue;
        seenStartUtc.add(resolved.utcMs);
        const endUtcMs = resolved.utcMs + dur * MINUTE_MS;
        slots.push({
          startUtc: new Date(resolved.utcMs).toISOString(),
          endUtc: new Date(endUtcMs).toISOString(),
          startUtcMs: resolved.utcMs,
          endUtcMs,
          startLocal: `${dateStr}T${formatTimeParts(hour, minute)}`,
          utcOffsetMinutes: resolved.utcOffsetMinutes,
        });
      }
    }
  }

  slots.sort((a, b) => a.startUtcMs - b.startUtcMs);
  return slots.length > cap ? slots.slice(0, cap) : slots;
}

/**
 * Checks whether `[startUtcMs, startUtcMs + durationMinutes * 60_000)` is a generated slot on `calendar`.
 */
export function isGeneratedSlot(params: {
  readonly timeZone: string;
  readonly weeklyRules: readonly WeeklyRuleInput[];
  readonly exceptions: readonly CalendarExceptionInput[];
  readonly startUtcMs: number;
  readonly durationMinutes: number;
}): boolean {
  const local = formatUtcInZone(params.startUtcMs, params.timeZone);
  const prevDate = addDaysToLocalDate(local.localDate, -1) ?? local.localDate;
  const nextDate = addDaysToLocalDate(local.localDate, 1) ?? local.localDate;
  const candidates = expandSlotsForRange({
    timeZone: params.timeZone,
    weeklyRules: params.weeklyRules,
    exceptions: params.exceptions,
    fromDate: prevDate,
    toDate: nextDate,
    durationMinutes: params.durationMinutes,
    maxSlots: 2000,
  });
  return candidates.some((s) => s.startUtcMs === params.startUtcMs && s.endUtcMs === params.startUtcMs + params.durationMinutes * MINUTE_MS);
}

/**
 * Generates public summary windows for the next 14 days from rules and exceptions ONLY
 * (never subtracting holds or bookings per F03.S01.M02 privacy guarantee).
 */
export function generateSummaryWindows(params: {
  readonly timeZone: string;
  readonly weeklyRules: readonly WeeklyRuleInput[];
  readonly exceptions: readonly CalendarExceptionInput[];
  readonly nowMs: number;
  readonly granularity: 'slot' | 'day_part';
}): Array<{ readonly startUtc: string; readonly endUtc: string }> {
  const startLocal = formatUtcInZone(params.nowMs, params.timeZone).localDate;
  const endLocal = addDaysToLocalDate(startLocal, 14) ?? startLocal;
  const horizonEndMs = params.nowMs + 14 * DAY_MS;
  const slots = expandSlotsForRange({
    timeZone: params.timeZone,
    weeklyRules: params.weeklyRules,
    exceptions: params.exceptions,
    fromDate: startLocal,
    toDate: endLocal,
    maxSlots: 2000,
  }).filter((s) => s.startUtcMs >= params.nowMs && s.endUtcMs <= horizonEndMs);

  if (params.granularity === 'slot') {
    return slots.map((s) => ({ startUtc: s.startUtc, endUtc: s.endUtc }));
  }

  // Coarsen into day-part buckets (night 00-06, morning 06-12, afternoon 12-18, evening 18-24) per local date.
  const buckets = new Map<string, { startMs: number; endMs: number }>();
  for (const s of slots) {
    const localDate = s.startLocal.slice(0, 10);
    const hour = Number(s.startLocal.slice(11, 13));
    const part = hour < 6 ? 0 : hour < 12 ? 1 : hour < 18 ? 2 : 3;
    const key = `${localDate}#${part}`;
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, { startMs: s.startUtcMs, endMs: s.endUtcMs });
    } else {
      existing.startMs = Math.min(existing.startMs, s.startUtcMs);
      existing.endMs = Math.max(existing.endMs, s.endUtcMs);
    }
  }
  return [...buckets.values()]
    .sort((a, b) => a.startMs - b.startMs)
    .map((b) => ({ startUtc: new Date(b.startMs).toISOString(), endUtc: new Date(b.endMs).toISOString() }));
}
