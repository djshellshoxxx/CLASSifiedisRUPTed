// Pure UTC half-open interval calendar, sweep-line capacity check, DST-safe IANA blackout evaluation,
// and exact integer minor-unit rent calculation for F05.S01.M01.
import { appError, err, ok, parseIso, type AppError, type Result } from '@classrup/kernel';
import {
  DAY_MS,
  HOUR_MS,
  ISO_DATE_RE,
  MINUTE_MS,
  moneyWireFromBigInt,
  moneyWireToBigInt,
  type MoneyWire,
} from './common.ts';

export const CAPACITY_BLOCKING_STATUSES = new Set<string>([
  'confirmed',
  'handoff_pending',
  'in_use',
  'overdue',
  'frozen',
]);

export const MAX_BUSY_BLOCKS = 500;
export const MAX_HORIZON_DAYS = 365;
export const MAX_DURATION_DAYS = 90;
export const MAX_BUFFER_PLUS_MIN_DURATION_MINUTES = 4320;

export interface OccupiedInterval {
  readonly id?: string;
  readonly occupiedFrom: string;
  readonly occupiedUntil: string;
  readonly units: number;
  readonly status: string;
}

export interface BusyBlock {
  readonly fromUtc: string;
  readonly untilUtc: string;
  readonly units: number;
}

/** Validate an IANA time zone string using Intl.DateTimeFormat. */
export function isValidIanaTimeZone(tz: string): boolean {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 100 || /\s/.test(tz)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Format a UTC millisecond timestamp as local YYYY-MM-DD in the given IANA timeZone. */
export function formatLocalDateInZone(utcMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(utcMs));
  let year = '0000';
  let month = '00';
  let day = '00';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year}-${month}-${day}`;
}

/**
 * Returns true if the half-open UTC interval [startsAtMs, endsAtMs) touches any blackout date
 * evaluated in the offering's local IANA time zone (DST-safe).
 */
export function touchesBlackoutDate(
  startsAtMs: number,
  endsAtMs: number,
  timeZone: string,
  blackoutDates: readonly string[],
): boolean {
  if (blackoutDates.length === 0 || endsAtMs <= startsAtMs) return false;
  const set = new Set<string>();
  for (const d of blackoutDates) {
    if (ISO_DATE_RE.test(d)) set.add(d);
  }
  if (set.size === 0) return false;
  const lastInstant = endsAtMs - 1;
  // Step by 6 hours so even extreme DST transitions or timezone offsets never skip a local calendar day.
  const stepMs = 6 * HOUR_MS;
  for (let t = startsAtMs; t < lastInstant; t += stepMs) {
    if (set.has(formatLocalDateInZone(t, timeZone))) return true;
  }
  return set.has(formatLocalDateInZone(lastInstant, timeZone));
}

/** Compute occupied interval [startsAt - bufferBefore, endsAt + bufferAfter) in UTC ISO strings. */
export function computeOccupiedInterval(
  startsAtIso: string,
  endsAtIso: string,
  bufferBeforeMinutes: number,
  bufferAfterMinutes: number,
): Result<{ readonly occupiedFrom: string; readonly occupiedUntil: string; readonly fromMs: number; readonly untilMs: number }, AppError> {
  const startMs = parseIso(startsAtIso);
  const endMs = parseIso(endsAtIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'endsAt', code: 'invalid_interval' }] }));
  }
  const fromMs = startMs - bufferBeforeMinutes * MINUTE_MS;
  const untilMs = endMs + bufferAfterMinutes * MINUTE_MS;
  return ok({
    occupiedFrom: new Date(fromMs).toISOString(),
    occupiedUntil: new Date(untilMs).toISOString(),
    fromMs,
    untilMs,
  });
}

/**
 * Sweep-line half-open overlap check (V05).
 * Returns true if adding `candidateUnits` over [candidateFromMs, candidateUntilMs) never exceeds `quantity`
 * at any instant, counting all reservations in CAPACITY_BLOCKING_STATUSES (including frozen).
 * `excludeId` allows renegotiating an existing reservation without counting its old slot against itself.
 */
export function fitsCapacity(
  existing: readonly OccupiedInterval[],
  candidateFromMs: number,
  candidateUntilMs: number,
  candidateUnits: number,
  quantity: number,
  excludeId?: string,
): boolean {
  if (candidateUntilMs <= candidateFromMs || candidateUnits < 1 || candidateUnits > quantity) {
    return false;
  }
  const events: Array<{ readonly t: number; readonly delta: number }> = [];
  for (const r of existing) {
    if (excludeId !== undefined && r.id === excludeId) continue;
    if (!CAPACITY_BLOCKING_STATUSES.has(r.status)) continue;
    const rFrom = parseIso(r.occupiedFrom);
    const rUntil = parseIso(r.occupiedUntil);
    if (!Number.isFinite(rFrom) || !Number.isFinite(rUntil) || rUntil <= rFrom) continue;
    const clipStart = Math.max(rFrom, candidateFromMs);
    const clipEnd = Math.min(rUntil, candidateUntilMs);
    if (clipStart < clipEnd) {
      events.push({ t: clipStart, delta: r.units });
      events.push({ t: clipEnd, delta: -r.units });
    }
  }
  if (events.length === 0) return candidateUnits <= quantity;
  // At equal timestamps, process ends (negative delta) before starts (positive delta) for half-open [a, b).
  events.sort((a, b) => (a.t !== b.t ? a.t - b.t : a.delta - b.delta));
  let activeUnits = 0;
  let i = 0;
  while (i < events.length) {
    const t = events[i]!.t;
    while (i < events.length && events[i]!.t === t) {
      activeUnits += events[i]!.delta;
      i++;
    }
    if (t < candidateUntilMs) {
      // Never exceed quantity and never add units where fork excess already exists.
      if (activeUnits > quantity || activeUnits + candidateUnits > quantity) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Aggregate capacity-blocking reservations in [windowFromMs, windowUntilMs) into disjoint
 * anonymous busy blocks `{ fromUtc, untilUtc, units }` (max 500 blocks, zero identities).
 */
export function buildBusyBlocks(
  reservations: readonly OccupiedInterval[],
  windowFromMs: number,
  windowUntilMs: number,
  maxBlocks: number = MAX_BUSY_BLOCKS,
): readonly BusyBlock[] {
  if (windowUntilMs <= windowFromMs) return [];
  const events: Array<{ readonly t: number; readonly delta: number }> = [];
  for (const r of reservations) {
    if (!CAPACITY_BLOCKING_STATUSES.has(r.status)) continue;
    const rFrom = parseIso(r.occupiedFrom);
    const rUntil = parseIso(r.occupiedUntil);
    if (!Number.isFinite(rFrom) || !Number.isFinite(rUntil) || rUntil <= rFrom) continue;
    const clipStart = Math.max(rFrom, windowFromMs);
    const clipEnd = Math.min(rUntil, windowUntilMs);
    if (clipStart < clipEnd) {
      events.push({ t: clipStart, delta: r.units });
      events.push({ t: clipEnd, delta: -r.units });
    }
  }
  if (events.length === 0) return [];
  events.sort((a, b) => (a.t !== b.t ? a.t - b.t : a.delta - b.delta));

  const raw: BusyBlock[] = [];
  let active = 0;
  let prevT: number | undefined;
  let i = 0;
  while (i < events.length) {
    const t = events[i]!.t;
    if (prevT !== undefined && t > prevT && active > 0) {
      const prevBlock = raw[raw.length - 1];
      const fromUtc = new Date(prevT).toISOString();
      const untilUtc = new Date(t).toISOString();
      if (prevBlock && prevBlock.untilUtc === fromUtc && prevBlock.units === active) {
        raw[raw.length - 1] = { fromUtc: prevBlock.fromUtc, untilUtc, units: active };
      } else {
        raw.push({ fromUtc, untilUtc, units: active });
      }
    }
    while (i < events.length && events[i]!.t === t) {
      active += events[i]!.delta;
      i++;
    }
    prevT = t;
  }
  return raw.slice(0, maxBlocks);
}

/**
 * Exact integer minor-unit rent calculation (F05.S01.M01 / CTR-MNY-001):
 * `rent = units * ceil(elapsedMs / unitMs) * rateMinor`. Zero floating-point rounding.
 */
export function computeRentalRent(input: {
  readonly startsAtIso: string;
  readonly endsAtIso: string;
  readonly units: number;
  readonly rateUnit: 'hour' | 'day';
  readonly hourlyRate?: MoneyWire;
  readonly dailyRate?: MoneyWire;
}): Result<MoneyWire, AppError> {
  const startMs = parseIso(input.startsAtIso);
  const endMs = parseIso(input.endsAtIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'endsAt', code: 'invalid_interval' }] }));
  }
  if (!Number.isInteger(input.units) || input.units < 1) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'units', code: 'invalid_units' }] }));
  }
  const rate = input.rateUnit === 'hour' ? input.hourlyRate : input.dailyRate;
  if (!rate) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'rateUnit', code: 'rate_unavailable' }] }));
  }
  const rateMinor = moneyWireToBigInt(rate);
  if (!rateMinor.ok || rateMinor.value <= 0n) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'rateUnit', code: 'invalid_rate' }] }));
  }
  const durationMs = BigInt(endMs - startMs);
  const unitMs = BigInt(input.rateUnit === 'hour' ? HOUR_MS : DAY_MS);
  const billableUnits = (durationMs + unitMs - 1n) / unitMs;
  const totalMinor = BigInt(input.units) * billableUnits * rateMinor.value;
  return moneyWireFromBigInt(totalMinor, rate.currency);
}

/** Check whether all active/frozen reservations for an offering have any fork excess (> quantity). */
export function hasCapacityExcess(
  reservations: readonly OccupiedInterval[],
  quantity: number,
): boolean {
  const events: Array<{ readonly t: number; readonly delta: number }> = [];
  for (const r of reservations) {
    if (!CAPACITY_BLOCKING_STATUSES.has(r.status)) continue;
    const rFrom = parseIso(r.occupiedFrom);
    const rUntil = parseIso(r.occupiedUntil);
    if (!Number.isFinite(rFrom) || !Number.isFinite(rUntil) || rUntil <= rFrom) continue;
    events.push({ t: rFrom, delta: r.units });
    events.push({ t: rUntil, delta: -r.units });
  }
  events.sort((a, b) => (a.t !== b.t ? a.t - b.t : a.delta - b.delta));
  let active = 0;
  let i = 0;
  while (i < events.length) {
    const t = events[i]!.t;
    while (i < events.length && events[i]!.t === t) {
      active += events[i]!.delta;
      i++;
    }
    if (active > quantity) return true;
  }
  return false;
}
