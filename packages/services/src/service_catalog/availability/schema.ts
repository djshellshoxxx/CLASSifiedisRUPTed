// F03.S01.M02 Service availability domain model, schemas, state machine, errors, events, and repositories.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import { storedStatementEnvelopeSchema } from '@classrup/commerce';
import {
  actorDidSchema,
  cidSchema,
  defineServicesErrors,
  relaySyncRecordSchema,
  uuidAnySchema,
} from '../../shared.ts';
import { LOCAL_DATE_RE, LOCAL_TIME_RE } from './tz.ts';

export const AVAILABILITY_MODULE = 'F03.S01.M02' as const;
export const CALENDAR_SCHEMA = 'classrup.services.calendar/v1' as const;
export const SLOT_HOLD_SCHEMA = 'classrup.services.slot_hold/v1' as const;
export const AVAILABILITY_SUMMARY_STATEMENT = 'classrup.services.availability_summary/v1' as const;
export const DEFAULT_TZDB_VERSION = '2026b' as const;

export const MIN_HOLD_TTL_MS = 300_000; // 5 minutes
export const DEFAULT_HOLD_TTL_MS = 900_000; // 15 minutes
export const MAX_HOLD_TTL_MS = 259_500_000; // 72 hours 5 minutes
export const EXTEND_WINDOW_MS = 24 * 3_600_000; // 24 hours
export const SUMMARY_EXPIRY_DAYS = 14;
export const MAX_HOLDS_PER_CLIENT = 3;
export const MAX_HOLDS_PER_CALENDAR = 50;
export const MAX_EXCEPTIONS = 200;
export const MAX_WEEKLY_RULES = 28;
export const MAX_LIST_SLOTS_DAYS = 31;
export const MAX_LIST_SLOTS = 2000;

export const availabilityErrors = defineServicesErrors({
  SERVICES_TZ_UNKNOWN: { status: 422, retryable: false },
  SERVICES_SLOT_UNAVAILABLE: { status: 409, retryable: false },
  SERVICES_HOLD_LIMIT: { status: 409, retryable: false },
  SERVICES_PUBLISH_CONSENT_MISSING: { status: 412, retryable: false },
});

export const timeWindowSchema = z.strictObject({
  startLocal: z.string().regex(LOCAL_TIME_RE),
  endLocal: z.string().regex(LOCAL_TIME_RE),
  slotMinutes: z.int().min(15).max(240),
});
export type CalendarTimeWindow = z.output<typeof timeWindowSchema>;

export const weeklyRuleSchema = z.strictObject({
  isoWeekday: z.int().min(1).max(7),
  startLocal: z.string().regex(LOCAL_TIME_RE),
  endLocal: z.string().regex(LOCAL_TIME_RE),
  slotMinutes: z.int().min(15).max(240),
});
export type WeeklyRule = z.output<typeof weeklyRuleSchema>;

export const calendarExceptionSchema = z.strictObject({
  localDate: z.string().regex(LOCAL_DATE_RE),
  kind: z.enum(['closed', 'open_extra']),
  windows: z.array(timeWindowSchema).max(24).optional(),
});
export type CalendarException = z.output<typeof calendarExceptionSchema>;

export const summaryGranularitySchema = z.enum(['slot', 'day_part']);
export type SummaryGranularity = z.output<typeof summaryGranularitySchema>;

export const availabilityCalendarSchema = z.strictObject({
  id: uuidv7String(),
  tenantId: z.string().min(1).max(128),
  providerId: actorDidSchema,
  offeringId: uuidv7String().optional(),
  timeZone: z.string().min(1).max(64),
  tzdbVersion: z.string().min(1).max(32),
  weeklyRules: z.array(weeklyRuleSchema).max(MAX_WEEKLY_RULES),
  exceptions: z.array(calendarExceptionSchema).max(MAX_EXCEPTIONS),
  bufferBeforeMinutes: z.int().min(0).max(120),
  bufferAfterMinutes: z.int().min(0).max(120),
  minNoticeMinutes: z.int().min(0).max(20_160),
  horizonDays: z.int().min(1).max(180),
  summaryCid: cidSchema.optional(),
  summarySeq: z.int().min(0),
  summaryExpiresAt: timestamp().optional(),
  summaryGranularity: summaryGranularitySchema.optional(),
  summarySignerKeyId: z.string().min(1).max(256).optional(),
  summaryDestinations: z.array(z.string().min(1).max(256)).max(5).optional(),
  syncState: z.record(z.string().max(256), relaySyncRecordSchema),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type AvailabilityCalendar = z.output<typeof availabilityCalendarSchema>;

export const slotHoldStatusSchema = z.enum(['held', 'committed', 'released', 'expired']);
export type SlotHoldStatus = z.output<typeof slotHoldStatusSchema>;

export const slotHoldReleaseReasonSchema = z.enum([
  'quote_declined',
  'quote_withdrawn',
  'quote_expired',
  'superseded',
  'request_cancelled',
  'offering_withdrawn',
  'booking_cancelled',
  'expired',
  'provider_released',
  'blocked',
]);
export type SlotHoldReleaseReason = z.output<typeof slotHoldReleaseReasonSchema>;

export const slotHoldMachine = defineMachine({
  initial: 'held' as const,
  terminal: ['released', 'expired'] as const,
  transitions: [
    { from: 'held', on: 'commit', to: 'committed' },
    { from: 'held', on: 'extend', to: 'held' },
    { from: 'held', on: 'reconfirm', to: 'held' },
    { from: 'held', on: 'release', to: 'released' },
    { from: 'held', on: 'expire', to: 'expired' },
    { from: 'committed', on: 'booking_cancelled', to: 'released' },
  ],
});

export const slotHoldSchema = z.strictObject({
  id: uuidv7String(),
  calendarId: uuidv7String(),
  startUtc: timestamp(),
  endUtc: timestamp(),
  quoteId: uuidAnySchema.optional(),
  holderId: actorDidSchema,
  status: slotHoldStatusSchema,
  heldAt: timestamp(),
  expiresAt: timestamp(),
  extendedAt: timestamp().optional(),
  reholdOf: uuidv7String().optional(),
  needsReconfirmation: z.boolean(),
  kept: z.boolean(),
  releaseReason: slotHoldReleaseReasonSchema.optional(),
  releasedAt: timestamp().optional(),
  localWallStart: z.string().min(1).max(32).optional(),
  revision: z.int().min(1),
});
export type SlotHold = z.output<typeof slotHoldSchema>;

export const availabilitySummaryPayloadSchema = z.strictObject({
  providerId: actorDidSchema,
  offeringId: uuidv7String().optional(),
  timeZone: z.string().min(1).max(64),
  windows: z.array(z.strictObject({ startUtc: timestamp(), endUtc: timestamp() })).max(2000),
  granularity: summaryGranularitySchema,
  issuedAt: timestamp(),
  expiresAt: timestamp(),
  seq: z.int().min(1),
  prev: cidSchema.nullable(),
});
export type AvailabilitySummaryPayload = z.output<typeof availabilitySummaryPayloadSchema>;

export const storedAvailabilitySummarySchema = z.strictObject({
  summaryKey: z.string().min(1).max(256),
  providerId: actorDidSchema,
  offeringId: uuidv7String().optional(),
  cid: cidSchema,
  seq: z.int().min(1),
  payload: availabilitySummaryPayloadSchema,
  envelope: storedStatementEnvelopeSchema.optional(),
  receivedAt: timestamp(),
  signatureValid: z.boolean(),
});
export type StoredAvailabilitySummary = z.output<typeof storedAvailabilitySummarySchema>;

export const availabilityQuarantineSchema = z.strictObject({
  cid: z.string().max(200).optional(),
  reason: z.string().min(1).max(120),
  author: z.string().max(200).optional(),
  at: timestamp(),
});
export type AvailabilityQuarantineRecord = z.output<typeof availabilityQuarantineSchema>;

export const calendarRepo = defineRepo({
  type: 'services.calendar',
  schema: availabilityCalendarSchema,
  indexes: {
    provider: (c) => c.providerId,
    offering: (c) => c.offeringId ?? null,
    providerOffering: (c) => `${c.providerId}\u0001${c.offeringId ?? '*'}`,
  },
});

export const slotHoldRepo = defineRepo({
  type: 'services.slot_hold',
  schema: slotHoldSchema,
  indexes: {
    calendar: (h) => h.calendarId,
    quote: (h) => h.quoteId ?? null,
    holder: (h) => h.holderId,
    calendarStatus: (h) => `${h.calendarId}\u0001${h.status}`,
  },
});

export const availabilitySummaryRepo = defineRepo({
  type: 'services.availability_summary',
  schema: storedAvailabilitySummarySchema,
  indexes: {
    provider: (s) => s.providerId,
    offering: (s) => s.offeringId ?? null,
    expiresAt: (s) => s.payload.expiresAt,
  },
});

export const availabilityQuarantineRepo = defineRepo({
  type: 'services.availability_quarantine',
  schema: availabilityQuarantineSchema,
  indexes: {
    at: (q) => q.at,
  },
});

export const availabilityChangedEvent = defineEvent(
  'services.availability.changed',
  1,
  'P3',
  z.strictObject({
    calendarId: uuidv7String(),
    providerId: actorDidSchema,
    revision: z.int().min(1),
    reason: z.enum(['rules', 'exception', 'tzdb']),
    affectedHoldIds: z.array(uuidv7String()).max(500),
  }),
);

export const slotHeldEvent = defineEvent(
  'services.slot.held',
  1,
  'P2',
  z.strictObject({
    holdId: uuidv7String(),
    calendarId: uuidv7String(),
    quoteId: uuidAnySchema.optional(),
    holderId: actorDidSchema,
    startUtc: timestamp(),
    endUtc: timestamp(),
    expiresAt: timestamp(),
    reholdOf: uuidv7String().optional(),
    needsReconfirmation: z.boolean(),
  }),
);

export const slotCommittedEvent = defineEvent(
  'services.slot.committed',
  1,
  'P2',
  z.strictObject({
    holdId: uuidv7String(),
    calendarId: uuidv7String(),
    quoteId: uuidAnySchema.optional(),
    startUtc: timestamp(),
    endUtc: timestamp(),
  }),
);

export const slotReleasedEvent = defineEvent(
  'services.slot.released',
  1,
  'P2',
  z.strictObject({
    holdId: uuidv7String(),
    calendarId: uuidv7String(),
    quoteId: uuidAnySchema.optional(),
    reason: slotHoldReleaseReasonSchema,
  }),
);

// Inbound event views consumed by F03.S01.M02
export const availabilityQuoteDeclinedView = defineEvent(
  'services.quote.declined',
  1,
  'P2',
  z.looseObject({
    quoteId: uuidAnySchema.optional(),
    reason: z.string().max(64).optional(),
  }),
);

export const availabilityQuoteExpiredView = defineEvent(
  'services.quote.expired',
  1,
  'P2',
  z.looseObject({
    quoteId: uuidAnySchema,
  }),
);

export const availabilityBookingCancelledView = defineEvent(
  'services.booking.cancelled',
  1,
  'P2',
  z.looseObject({
    bookingId: uuidAnySchema,
    quoteId: uuidAnySchema.optional(),
    slotHoldId: uuidv7String().optional(),
  }),
);

export const availabilityBlockAddedView = defineEvent(
  'identity.block.added',
  1,
  'P3',
  z.looseObject({
    blockerDid: z.string().max(256).optional(),
    blockedDid: z.string().max(256),
  }),
);

export const availabilityDeviceKeyRevokedView = defineEvent(
  'identity.device_key.revoked',
  1,
  'P1',
  z.looseObject({
    keyId: z.string().max(256).optional(),
    did: z.string().max(256).optional(),
  }),
);

export const availabilityDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.looseObject({
    requestId: z.string().max(256).optional(),
    did: z.string().max(256).optional(),
    pseudonym: z.string().max(256).optional(),
  }),
);
