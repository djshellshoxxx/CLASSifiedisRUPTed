// F11.S03.M03 Account & Relay Migration (PS-090): domain model, state machine, constants, and events.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  z,
  type ReadRepo,
  type StoredRecord,
} from '@classrup/kernel';

export const MIGRATION_MODULE = 'F11.S03.M03';
export const MOVE_VETO_WINDOW_MS = 24 * 3_600_000;
export const MOVE_KEY_MIN_AGE_MS = 24 * 3_600_000;
export const MOVE_COOLDOWN_MS = 30 * 86_400_000;
export const MOVE_REDIRECT_TTL_MS = 180 * 86_400_000;
export const MOVE_PREPARED_IDLE_TTL_MS = 14 * 86_400_000;
export const MOVE_DIRECT_CLOCK_SKEW_MS = 10 * 60_000;
export const MOVE_MAX_PER_90_DAYS = 3;
export const MOVE_90_DAYS_MS = 90 * 86_400_000;
export const MOVE_COPY_MIN_RATIO = 0.99;

export const MIGRATION_KINDS = ['account', 'relay'] as const;
export type MigrationKind = (typeof MIGRATION_KINDS)[number];
export const MIGRATION_DIRECTIONS = ['own', 'observed'] as const;
export type MigrationDirection = (typeof MIGRATION_DIRECTIONS)[number];
export const MIGRATION_WINDOW_SOURCES = ['own_clock', 'first_receipt', 'old_relay_receipt'] as const;
export type MigrationWindowSource = (typeof MIGRATION_WINDOW_SOURCES)[number];
export const MIGRATION_STATUSES = ['prepared', 'announced', 'effective', 'cancelled', 'closed'] as const;
export type MigrationStatus = (typeof MIGRATION_STATUSES)[number];

export const copyProgressSchema = z.strictObject({
  records: z.int().min(0),
  tombstones: z.int().min(0),
  delivered: z.int().min(0),
  failed: z.int().min(0),
});
export type CopyProgress = z.output<typeof copyProgressSchema>;

export const migrationRecordSchema = z.strictObject({
  id: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  kind: z.enum(MIGRATION_KINDS),
  direction: z.enum(MIGRATION_DIRECTIONS),
  subject: z.string().min(1).max(200),
  fromRelay: z.string().min(1).max(200),
  toRelay: z.string().min(1).max(200),
  moveCid: z.string().max(200).optional(),
  signerKey: z.string().max(200).optional(),
  announcedAt: timestamp().optional(),
  firstReceivedAt: timestamp().optional(),
  windowSource: z.enum(MIGRATION_WINDOW_SOURCES),
  effectiveAt: timestamp().optional(),
  redirectUntil: timestamp().optional(),
  copyProgress: copyProgressSchema,
  vetoedBy: z.string().max(200).optional(),
  conflictId: z.string().max(128).optional(),
  status: z.enum(MIGRATION_STATUSES),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type MigrationRecord = z.output<typeof migrationRecordSchema>;

export const migrationRepo = defineRepo({
  type: 'federation.migration',
  schema: migrationRecordSchema,
  indexes: {
    subject: (d) => d.subject,
    status: (d) => d.status,
    direction: (d) => d.direction,
    moveCid: (d) => d.moveCid ?? null,
  },
});

export const migrationMachine = defineMachine({
  initial: 'prepared',
  terminal: ['cancelled', 'closed'],
  transitions: [
    { from: 'prepared', to: 'announced', on: 'announce' },
    { from: 'prepared', to: 'cancelled', on: 'cancel' },
    { from: 'announced', to: 'effective', on: 'promote' },
    { from: 'announced', to: 'cancelled', on: 'cancel' },
    { from: 'effective', to: 'closed', on: 'close' },
  ],
});

export const accountMovedEvent = defineEvent(
  'federation.account.moved',
  1,
  'P0',
  z.strictObject({
    subject: z.string(),
    kind: z.enum(MIGRATION_KINDS),
    fromRelay: z.string(),
    toRelay: z.string(),
    moveCid: z.string(),
    effectiveAt: timestamp(),
    redirectUntil: timestamp(),
  }),
);

export function collectAllMigrations(
  repo: ReadRepo<MigrationRecord, 'subject' | 'status' | 'direction' | 'moveCid'>,
): StoredRecord<MigrationRecord>[] {
  const out: StoredRecord<MigrationRecord>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}
