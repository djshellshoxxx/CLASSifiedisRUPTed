// F10.S01.M04 Account and data deletion domain model, schemas, state machine, errors, events,
// repositories, DeletionPort contract, and HMAC pseudonym / ledger key derivation.
import {
  defineErrors,
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';

export const DELETION_MODULE = 'F10.S01.M04';

export const DELETION_GRACE_MS = 14 * 86_400_000;
export const DELETION_MAX_DEFERRAL_MS = 30 * 86_400_000;
export const DELETION_LEDGER_RETENTION_MS = 180 * 86_400_000;
export const DELETION_STATEMENT_MAX_AGE_MS = 30 * 86_400_000;
export const DELETION_STATEMENT_CLOCK_SKEW_MS = 10 * 60_000;
export const DELETION_MAX_TOMBSTONES_PER_BATCH = 100;
export const DELETION_MAX_STEP_ATTEMPTS = 8;
export const DELETION_FRESH_UNLOCK_MS = 5 * 60_000;

export const DELETION_STEP_ORDER = [
  'sign',
  'revoke_keys',
  'pseudonymize',
  'shred',
  'purge',
  'destroy_keys',
] as const;

export type DeletionStepName = (typeof DELETION_STEP_ORDER)[number];

export const DELETION_STATUSES = [
  'pending_grace',
  'deferred',
  'executing',
  'failed',
  'completed',
  'cancelled',
] as const;

export type DeletionStatus = (typeof DELETION_STATUSES)[number];

export const DELETION_ACTIVE_STATUSES: ReadonlySet<DeletionStatus> = new Set([
  'pending_grace',
  'deferred',
  'executing',
  'failed',
]);

export const DELETION_REQUEST_SCHEMA = 'classrup.privacy.deletion_request/v1';
export const DELETION_STATEMENT_TYPE = 'classrup.privacy.deletion_statement/v1';
export const DELETION_NOTICE_TYPE = 'classrup.privacy.deletion_notice/v1';

const CANONICAL_RELAY_ID_RE = /^relay:[a-z2-7]{26}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;

export const deletionErrors = defineErrors({
  PRIVACY_DELETION_STATEMENT_INVALID: { status: 422, retryable: false },
  PRIVACY_DELETION_PENDING: { status: 409, retryable: false },
  PRIVACY_DELETION_GRACE_ACTIVE: { status: 409, retryable: false },
  PRIVACY_DELETION_DEFERRAL_LIMIT: { status: 409, retryable: false },
  PRIVACY_DELETION_PLAN_MISSING: { status: 500, retryable: false },
});

export const deletionStepSchema = z.strictObject({
  moduleId: z.string().min(1).max(64),
  step: z.enum(DELETION_STEP_ORDER),
  state: z.enum(['pending', 'done', 'failed']),
  attempts: z.int().min(0).max(DELETION_MAX_STEP_ATTEMPTS),
});

export type DeletionStepState = z.output<typeof deletionStepSchema>;

export const deletionBlockerRecordSchema = z.strictObject({
  kind: z.string().min(1).max(64),
  ref: z.string().min(1).max(256),
});

export type DeletionBlockerSummary = z.output<typeof deletionBlockerRecordSchema>;

export const deletionRelayStateSchema = z.strictObject({
  relayId: z.string().min(1).max(128),
  statementCids: z.array(z.string().min(1).max(200)).max(100),
  syncState: z.enum(['prepared', 'transport_acknowledged', 'peer_accepted']),
  someRetained: z.boolean().optional(),
});

export type DeletionRelayState = z.output<typeof deletionRelayStateSchema>;

export const deletionCounterpartyStateSchema = z.strictObject({
  kind: z.enum(['commitment', 'departure']),
  commitmentRef: z.string().min(1).max(256).optional(),
  recipientDid: z.string().min(1).max(128),
  mailboxId: z.string().min(1).max(256),
  noticeCid: z.string().min(1).max(200),
  syncState: z.enum(['prepared', 'transport_acknowledged', 'peer_accepted']),
});

export type DeletionCounterpartyState = z.output<typeof deletionCounterpartyStateSchema>;

export const deletionRequestRecordSchema = z.strictObject({
  id: uuidv7String(),
  vaultId: z.string().min(1).max(128),
  did: z.string().min(1).max(128).optional(),
  status: z.enum(DELETION_STATUSES),
  requestedAt: timestamp(),
  graceEndsAt: timestamp(),
  deferredUntil: timestamp().optional(),
  keepEvidence: z.boolean(),
  salt: z.string().regex(HEX_64_RE).optional(),
  pseudonym: z.string().regex(/^del-[a-z2-7]{16}$/).optional(),
  steps: z.array(deletionStepSchema).max(128),
  blockers: z.array(deletionBlockerRecordSchema).max(50),
  relays: z.array(deletionRelayStateSchema).max(20),
  counterparties: z.array(deletionCounterpartyStateSchema).max(1000),
  statementsSignedAt: timestamp().optional(),
  tombstoneCount: z.int().min(0),
  completedAt: timestamp().optional(),
  ledgerUntil: timestamp().optional(),
  residue: z.boolean(),
  revision: z.int().min(1),
});

export type DeletionRequestRecord = z.output<typeof deletionRequestRecordSchema>;

/** Exact allowlisted payload of classrup.privacy.deletion_statement/v1 (V08, V11). */
export const deletionStatementPayloadSchema = z.strictObject({
  requestId: uuidv7String(),
  relayId: z.string().regex(CANONICAL_RELAY_ID_RE),
  signedAt: timestamp(),
  batch: z.strictObject({
    index: z.int().min(1),
    total: z.int().min(1),
  }),
  tombstones: z.array(z.string().min(1).max(200)).max(DELETION_MAX_TOMBSTONES_PER_BATCH),
});

export type DeletionStatementPayload = z.output<typeof deletionStatementPayloadSchema>;

/** Exact allowlisted payload of classrup.privacy.deletion_notice/v1 for open commitments (V12). */
export const deletionCommitmentNoticePayloadSchema = z.strictObject({
  requestId: uuidv7String(),
  signedAt: timestamp(),
  kind: z.literal('commitment'),
  commitmentRef: z.strictObject({
    type: z.string().min(1).max(64),
    id: z.string().min(1).max(256),
  }),
  effectiveAt: timestamp(),
  recourse: z.enum(['dispute', 'recovery', 'none']),
});

/** Exact allowlisted payload of classrup.privacy.deletion_notice/v1 for thread departures (V12). */
export const deletionDepartureNoticePayloadSchema = z.strictObject({
  requestId: uuidv7String(),
  signedAt: timestamp(),
  kind: z.literal('departure'),
  effectiveAt: timestamp(),
  recourse: z.literal('none'),
});

export const deletionNoticePayloadSchema = z.discriminatedUnion('kind', [
  deletionCommitmentNoticePayloadSchema,
  deletionDepartureNoticePayloadSchema,
]);

export type DeletionNoticePayload = z.output<typeof deletionNoticePayloadSchema>;

/** Residue deletion ledger entry: holds ONLY ledgerKey (HMAC-SHA256 of did) and ledgerUntil. */
export const deletionLedgerEntrySchema = z.strictObject({
  ledgerKey: z.string().regex(HEX_64_RE),
  ledgerUntil: timestamp(),
});

export type DeletionLedgerEntry = z.output<typeof deletionLedgerEntrySchema>;

export const deletionLedgerMetaSchema = z.strictObject({
  ledgerSalt: z.string().regex(HEX_64_RE),
});

export const deletionRelayAppliedSchema = z.strictObject({
  authorDid: z.string().min(1).max(128),
  requestId: uuidv7String(),
  relayId: z.string().min(1).max(128),
  batchIndex: z.int().min(1),
  batchHash: z.string().regex(HEX_64_RE),
  purgedCount: z.int().min(0),
  someRetained: z.boolean(),
  appliedAt: timestamp(),
});

export type DeletionRelayAppliedRecord = z.output<typeof deletionRelayAppliedSchema>;

export const deletionMachine = defineMachine({
  initial: 'pending_grace',
  terminal: ['completed', 'cancelled'],
  transitions: [
    { from: 'pending_grace', to: 'cancelled', on: 'cancel' },
    { from: 'pending_grace', to: 'executing', on: 'begin_execution' },
    { from: 'pending_grace', to: 'deferred', on: 'defer' },
    { from: 'deferred', to: 'cancelled', on: 'cancel' },
    { from: 'deferred', to: 'executing', on: 'begin_execution' },
    { from: 'executing', to: 'completed', on: 'complete' },
    { from: 'executing', to: 'failed', on: 'fail' },
    { from: 'failed', to: 'executing', on: 'retry' },
  ],
});

export const deletionRequestedEvent = defineEvent(
  'privacy.deletion.requested',
  1,
  'P3',
  z.strictObject({
    requestId: uuidv7String(),
    graceEndsAt: timestamp(),
    keepEvidence: z.boolean(),
  }),
);

export const deletionCompletedEvent = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.strictObject({
    requestId: uuidv7String(),
    tombstoneCount: z.int().min(0),
    completedAt: timestamp(),
  }),
);

export const deletionCancelledEvent = defineEvent(
  'privacy.deletion.cancelled',
  1,
  'P3',
  z.strictObject({
    requestId: uuidv7String(),
    cancelledAt: timestamp(),
  }),
);

export const deletionRequestRepo = defineRepo({
  type: 'privacy.deletion_request',
  schema: deletionRequestRecordSchema,
  indexes: {
    status: (d) => d.status,
    graceEndsAt: (d) => d.graceEndsAt,
    active: (d) => (DELETION_ACTIVE_STATUSES.has(d.status) ? 'active' : null),
  },
});

export const deletionLedgerRepo = defineRepo({
  type: 'privacy.deletion_ledger',
  schema: deletionLedgerEntrySchema,
  indexes: {
    ledgerUntil: (d) => d.ledgerUntil,
  },
});

export const deletionLedgerMetaRepo = defineRepo({
  type: 'privacy.deletion_ledger_meta',
  schema: deletionLedgerMetaSchema,
  indexes: {},
});

export const deletionRelayAppliedRepo = defineRepo({
  type: 'privacy.deletion_relay_applied',
  schema: deletionRelayAppliedSchema,
  indexes: {
    authorDid: (d) => d.authorDid,
    requestKey: (d) => `${d.authorDid}\u0001${d.requestId}\u0001${d.batchIndex}`,
  },
});

// ------------------------------------------------------------------ DeletionPort (N6)

export interface DeletionPlanContext {
  readonly requestId: string;
  readonly did: string;
  readonly keepEvidence: boolean;
}

export interface DeletionBlocker {
  readonly kind: string;
  readonly ref: string;
  readonly counterparties: readonly string[];
}

export interface DeletionNoticeRecipient {
  readonly did: string;
  readonly mailboxId: string;
  readonly relayId: string;
}

export interface DeletionPlan {
  readonly moduleId: string;
  readonly willDelete: readonly string[];
  readonly willPseudonymize: readonly string[];
  readonly cannotRecall?: readonly string[];
  readonly blockers: readonly DeletionBlocker[];
  readonly noticeRecipients?: readonly DeletionNoticeRecipient[];
  readonly steps: readonly string[];
  /** Optional retention class marker (e.g. 'RET-OWNER-LIVE' for BlindMatch zero-tombstone erasure). */
  readonly retentionClass?: string;
}

export interface DeletionExecuteContext {
  readonly requestId: string;
  readonly tenantId: string;
  readonly step: string;
  readonly signer?: unknown;
  readonly outbox?: unknown;
}

export interface DeletionExecuteResult {
  readonly done: boolean;
  readonly counts: Readonly<Record<string, number>>;
}

export interface DeletionPseudonymizeContext {
  readonly requestId: string;
  readonly tenantId: string;
  readonly pseudonym: string;
}

export interface DeletionPseudonymizeResult {
  readonly count: number;
}

export interface DeletionPort {
  plan(ctx: DeletionPlanContext): DeletionPlan | Promise<DeletionPlan>;
  execute(ctx: DeletionExecuteContext): DeletionExecuteResult | Promise<DeletionExecuteResult>;
  pseudonymize(ctx: DeletionPseudonymizeContext): DeletionPseudonymizeResult | Promise<DeletionPseudonymizeResult>;
}

// ------------------------------------------------------------------ HMAC Pseudonym & Ledger Key Helpers

const BASE32_LOWER = 'abcdefghijklmnopqrstuvwxyz234567';

function encodeLowerBase32(bytes: Uint8Array, chars: number): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length && out.length < chars; i++) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5 && out.length < chars) {
      out += BASE32_LOWER[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/** Generates a 256-bit cryptographically random hex salt. */
export function randomSaltHex(): string {
  const buf = new Uint8Array(32);
  globalThis.crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

async function computeHmacBytes(salt: string, message: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(salt),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(message));
  return new Uint8Array(mac);
}

/** Derives 'del-' + 16 lowercase base32 characters of HMAC-SHA256(salt, did). */
export async function deriveDeletionPseudonym(salt: string, did: string): Promise<string> {
  const mac = await computeHmacBytes(salt, did);
  return `del-${encodeLowerBase32(mac, 16)}`;
}

/** Derives the 64-hex HMAC-SHA256(ledgerSalt, did) key stored in the residue deletion ledger. */
export async function deriveLedgerKey(ledgerSalt: string, did: string): Promise<string> {
  const mac = await computeHmacBytes(ledgerSalt, did);
  return bytesToHex(mac);
}
