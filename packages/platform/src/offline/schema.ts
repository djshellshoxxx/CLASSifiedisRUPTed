// F15.S01.M01 Offline sync outbox & storage status: schemas, state machine, repositories, errors, and classifications.
import {
  boundedString,
  decodableDid,
  defineErrors,
  defineEvent,
  defineMachine,
  defineRepo,
  isDecodableDid,
  strictObject,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import { RELAY_ID_RE } from '../configuration/tenants/index.ts';

export const OUTBOX_MODULE_ID = 'F15.S01.M01';
export const OUTBOX_ENTRY_SCHEMA_ID = 'classrup.platform.outbox_entry/v1';
export const RELAY_RECEIPT_SCHEMA_ID = 'classrup.platform.relay_receipt/v1';
export const RELAY_RESTORE_SCHEMA_ID = 'classrup.platform.relay_restore/v1';
export const RELAY_RECEIPT_SIGN_CONTEXT = 'classrup-relay-receipt:v1';
export const RELAY_RESTORE_SIGN_CONTEXT = 'classrup-relay-restore:v1';
export const OUTBOX_LOCK_NAME = 'classrup-outbox-replay';
export const OUTBOX_BROADCAST_CHANNEL = 'classrup-outbox';

export const OUTBOX_MAX_ENTRIES = 200;
export const OUTBOX_MAX_PAYLOAD_BYTES = 262_144;
export const OUTBOX_MAX_TOTAL_BYTES = 5_242_880;
export const OUTBOX_UNSENT_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // 604,800,000 ms (7 d)
export const OUTBOX_EXPIRY_WARNING_MS = 6 * 24 * 60 * 60 * 1000; // 518,400,000 ms (6 d)
export const OUTBOX_EXPIRY_WARNING_WINDOW_MS = 24 * 60 * 60 * 1000; // 86,400,000 ms (24 h before 7 d)
export const OUTBOX_MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000; // 2,592,000,000 ms (30 d)
export const OUTBOX_EXPIRED_STUB_TTL_MS = 24 * 60 * 60 * 1000; // 86,400,000 ms (24 h)
export const OUTBOX_PEER_ACCEPTED_TTL_MS = 60_000; // 60 s
export const OUTBOX_SENDING_STUCK_MS = 60_000; // 60 s
export const OUTBOX_REPLAY_WINDOW_MS = 23 * 60 * 60 * 1000; // 82,800,000 ms (23 h)
export const OUTBOX_MAX_ATTEMPTS = 6;
export const OUTBOX_BACKOFF_BASE_MS = 500;
export const OUTBOX_BACKOFF_CAP_MS = 30_000;
export const OUTBOX_DIAGNOSTIC_LOG_CAP = 500;
export const STORAGE_EXPORT_OVERDUE_PERSISTED_DAYS = 30;
export const STORAGE_EXPORT_OVERDUE_UNPERSISTED_DAYS = 7;
export const STORAGE_EVICTION_USAGE_THRESHOLD = 0.8;

export const OUTBOX_ENTRY_STATES = [
  'prepared',
  'sending',
  'transport_acknowledged',
  'peer_accepted',
  'completed',
  'conflict',
  'failed',
  'expired',
  'discarded',
] as const;
export type OutboxEntryState = (typeof OUTBOX_ENTRY_STATES)[number];

export const OUTBOX_TERMINAL_STATES: ReadonlySet<OutboxEntryState> = new Set<OutboxEntryState>([
  'peer_accepted',
  'discarded',
  'expired',
]);

export type OutboxSyncDisplayState = 'local_committed' | OutboxEntryState;

export const OUTBOX_KINDS = ['statement', 'relay_command'] as const;
export type OutboxKind = (typeof OUTBOX_KINDS)[number];

export const OUTBOX_PRIVACY_CLASSES = ['P0', 'P1', 'P2'] as const;
export type OutboxPrivacyClass = (typeof OUTBOX_PRIVACY_CLASSES)[number];

export const OUTBOX_ACKNOWLEDGERS = ['counterparty', 'none'] as const;
export type OutboxAcknowledger = (typeof OUTBOX_ACKNOWLEDGERS)[number];

export const OUTBOX_REPLAY_SAFETIES = ['expected_revision', 'deterministic_id', 'read_back', 'statement_cid'] as const;
export type OutboxReplaySafety = (typeof OUTBOX_REPLAY_SAFETIES)[number];

export const OUTBOX_FAILURE_REASONS = ['retry_exhausted', 'rejected', 'relay_rejected', 'unsafe_replay'] as const;
export type OutboxFailureReason = (typeof OUTBOX_FAILURE_REASONS)[number];

export const OUTBOX_DISCARD_REASONS = ['user', 'superseded', 'rerouted'] as const;
export type OutboxDiscardReason = (typeof OUTBOX_DISCARD_REASONS)[number];

export const OUTBOX_EXPIRED_OUTCOMES = ['unsent', 'unconfirmed'] as const;
export type OutboxExpiredOutcome = (typeof OUTBOX_EXPIRED_OUTCOMES)[number];

export const OUTBOX_HELD_REASONS = ['recipient_unresolved'] as const;
export type OutboxHeldReason = (typeof OUTBOX_HELD_REASONS)[number];

export const outboxErrors = defineErrors({
  PLATFORM_OUTBOX_NOT_DELIVERABLE: { status: 409, retryable: false },
  PLATFORM_OUTBOX_CLASS_FORBIDDEN: { status: 422, retryable: false },
  PLATFORM_OUTBOX_FULL: { status: 409, retryable: false },
  PLATFORM_OUTBOX_STORAGE_UNAVAILABLE: { status: 503, retryable: false },
  PLATFORM_OUTBOX_ACK_MISMATCH: { status: 422, retryable: false },
  PLATFORM_OUTBOX_REPLAY_UNSAFE: { status: 409, retryable: false },
  PLATFORM_OUTBOX_RECEIPT_INVALID: { status: 502, retryable: true },
  PLATFORM_OUTBOX_RELAY_FROZEN: { status: 409, retryable: false },
});

/** Single OutboxEntry state machine (F15.S01.M01 / CTR-IDM-001 IDM-7). */
export const outboxEntryMachine = defineMachine({
  initial: 'prepared',
  terminal: ['peer_accepted', 'discarded', 'expired'],
  transitions: [
    { from: 'prepared', to: 'sending', on: 'begin_send' },
    { from: 'prepared', to: 'prepared', on: 'export_direct' },
    { from: 'prepared', to: 'discarded', on: 'discard' },
    { from: 'prepared', to: 'expired', on: 'expire' },
    { from: 'prepared', to: 'peer_accepted', on: 'peer_ack' },
    { from: 'sending', to: 'transport_acknowledged', on: 'transport_ack' },
    { from: 'sending', to: 'completed', on: 'complete' },
    { from: 'sending', to: 'prepared', on: 'retry_later' },
    { from: 'sending', to: 'prepared', on: 'hold_unresolved' },
    { from: 'sending', to: 'prepared', on: 'recover_stuck' },
    { from: 'sending', to: 'conflict', on: 'conflict' },
    { from: 'sending', to: 'failed', on: 'fail' },
    { from: 'sending', to: 'peer_accepted', on: 'peer_ack' },
    { from: 'transport_acknowledged', to: 'peer_accepted', on: 'peer_ack' },
    { from: 'transport_acknowledged', to: 'conflict', on: 'conflict' },
    { from: 'transport_acknowledged', to: 'expired', on: 'expire' },
    { from: 'transport_acknowledged', to: 'prepared', on: 'restore_requeue' },
    { from: 'completed', to: 'prepared', on: 'restore_requeue' },
    { from: 'conflict', to: 'discarded', on: 'discard' },
    { from: 'conflict', to: 'expired', on: 'expire' },
    { from: 'failed', to: 'prepared', on: 'retry' },
    { from: 'failed', to: 'discarded', on: 'discard' },
    { from: 'failed', to: 'expired', on: 'expire' },
    { from: 'failed', to: 'peer_accepted', on: 'peer_ack' },
  ],
});

/**
 * Shared SyncState mapping for the UI chip and F14.S01.M02 spokenSync (T37):
 * - no entry -> local_committed
 * - expired with expiredOutcome 'unconfirmed' -> transport_acknowledged (never shown as failed or unsent)
 * - otherwise -> entry.state
 */
export function syncStateOf(entry: Pick<OutboxEntry, 'state' | 'expiredOutcome'> | undefined): OutboxSyncDisplayState {
  if (!entry) return 'local_committed';
  if (entry.state === 'expired' && entry.expiredOutcome === 'unconfirmed') return 'transport_acknowledged';
  return entry.state;
}

export function syncCatalogKeyOf(entry: Pick<OutboxEntry, 'state' | 'expiredOutcome'> | undefined): string {
  return `sync.state.${syncStateOf(entry)}`;
}

// ------------------------------------------------------------------ destination & format helpers

const MAILBOX_DEST_RE = /^relay:[a-z2-7]{26}\/mailbox\/[A-Za-z0-9_-]{1,128}$/;
const INDEX_DEST_RE = /^relay:[a-z2-7]{26}\/index\/[A-Za-z0-9_.-]{1,128}$/;
const HEX_DIGEST_RE = /^[0-9a-f]{64}$/i;
const CONTENT_CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;

export function isDirectDestination(dest: string): boolean {
  if (!dest.startsWith('direct:')) return false;
  return isDecodableDid(dest.slice('direct:'.length));
}

export function isRelayDestination(dest: string): boolean {
  return RELAY_ID_RE.test(dest) || MAILBOX_DEST_RE.test(dest) || INDEX_DEST_RE.test(dest);
}

export function isMailboxDestination(dest: string): boolean {
  return MAILBOX_DEST_RE.test(dest);
}

export function isCanonicalDestination(dest: string): boolean {
  return isRelayDestination(dest) || isDirectDestination(dest);
}

export function extractRelayIdFromDestination(dest: string): string | undefined {
  if (!isRelayDestination(dest)) return undefined;
  const slash = dest.indexOf('/');
  return slash === -1 ? dest : dest.slice(0, slash);
}

export const destinationDescriptorSchema = z.discriminatedUnion('kind', [
  strictObject({
    kind: z.literal('selected_relay'),
    relayId: z.string().max(64).refine((v) => RELAY_ID_RE.test(v), { params: { code: 'INVALID_RELAY_ID' } }),
  }),
  strictObject({
    kind: z.literal('recipient_mailbox'),
    recipientDid: decodableDid(),
    mailboxId: z.string().min(1).max(128),
    relayId: z.string().max(64).refine((v) => RELAY_ID_RE.test(v), { params: { code: 'INVALID_RELAY_ID' } }),
  }),
]);
export type DestinationDescriptor = z.output<typeof destinationDescriptorSchema>;

export function canonicalDestinationForDescriptor(desc: DestinationDescriptor): string {
  if (desc.kind === 'recipient_mailbox') {
    return `${desc.relayId}/mailbox/${desc.mailboxId}`;
  }
  return desc.relayId;
}

// ------------------------------------------------------------------ relay receipts, key history & restore

export const relayReceiptSchema = strictObject({
  schema: z.literal(RELAY_RECEIPT_SCHEMA_ID).optional(),
  relayId: z.string().max(64).refine((v) => RELAY_ID_RE.test(v), { params: { code: 'INVALID_RELAY_ID' } }),
  keyId: z.string().min(1).max(160),
  destination: z.string().min(1).max(256),
  digest: z.string().min(1).max(128),
  cid: z.string().min(1).max(128).optional(),
  receivedAt: timestamp(),
  epoch: z.int().min(0),
  seq: z.int().min(0),
  sig: z.string().min(1).max(256),
});
export type RelayReceipt = z.output<typeof relayReceiptSchema>;

export const relayRestoreAnnouncementSchema = strictObject({
  schema: z.literal(RELAY_RESTORE_SCHEMA_ID),
  relayId: z.string().max(64).refine((v) => RELAY_ID_RE.test(v), { params: { code: 'INVALID_RELAY_ID' } }),
  keyId: z.string().min(1).max(160),
  newEpoch: z.int().min(1),
  lastReceiptSeq: z.int().min(0),
  lostWindow: strictObject({
    from: timestamp(),
    to: timestamp(),
  }).optional(),
  issuedAt: timestamp(),
  sig: z.string().min(1).max(256),
});
export type RelayRestoreAnnouncement = z.output<typeof relayRestoreAnnouncementSchema>;

export const relayKeyEntrySchema = strictObject({
  keyId: z.string().min(1).max(160),
  publicKey: z.string().min(1).max(128).optional(),
  status: z.enum(['active', 'retired', 'revoked']),
  revokedAt: timestamp().optional(),
});
export type RelayKeyEntry = z.output<typeof relayKeyEntrySchema>;

export const relayKeyRotationSchema = strictObject({
  prevKeyId: z.string().min(1).max(160),
  nextKeyId: z.string().min(1).max(160),
  rotatedAt: timestamp().optional(),
});
export type RelayKeyRotation = z.output<typeof relayKeyRotationSchema>;

export const relayKeyHistorySchema = strictObject({
  relayId: z.string().max(64).refine((v) => RELAY_ID_RE.test(v), { params: { code: 'INVALID_RELAY_ID' } }),
  keys: z.array(relayKeyEntrySchema).max(64),
  rotations: z.array(relayKeyRotationSchema).max(128).optional(),
  restoreAnnouncements: z.array(relayRestoreAnnouncementSchema).max(32).optional(),
});
export type RelayKeyHistory = z.output<typeof relayKeyHistorySchema>;

// ------------------------------------------------------------------ OutboxEntry & OutboxMeta entities & repos

export const outboxErrorDetailSchema = strictObject({
  code: z.string().min(1).max(128),
  status: z.int().min(100).max(599),
  retryable: z.boolean(),
  currentRevision: z.int().min(0).optional(),
  fields: z.array(strictObject({ path: z.string().max(128), code: z.string().max(64) })).max(32).optional(),
  reasonCid: z.string().min(1).max(128).optional(),
  messageKey: z.string().min(1).max(128).optional(),
});
export type OutboxErrorDetail = z.output<typeof outboxErrorDetailSchema>;

export const outboxEntrySchema = strictObject({
  id: uuidv7String(),
  tenantId: uuidv7String(),
  principal: decodableDid(),
  destination: z.string().min(1).max(256).refine(isCanonicalDestination, { params: { code: 'INVALID_DESTINATION' } }),
  destinationDescriptor: destinationDescriptorSchema.optional(),
  seq: z.int().min(1),
  kind: z.enum(OUTBOX_KINDS),
  statementSchema: z.string().min(1).max(128).optional(),
  privacyClass: z.enum(OUTBOX_PRIVACY_CLASSES),
  acknowledger: z.enum(OUTBOX_ACKNOWLEDGERS),
  recipientDid: decodableDid().optional(),
  cid: z.string().min(1).max(128),
  payload: z.unknown(),
  payloadBytes: z.int().min(0).max(OUTBOX_MAX_PAYLOAD_BYTES),
  sentDigest: z.string().min(1).max(128).optional(),
  idempotencyKey: uuidv7String().optional(),
  expectedRevision: z.int().min(0).optional(),
  resourceId: z.string().min(1).max(256).optional(),
  replaySafety: z.enum(OUTBOX_REPLAY_SAFETIES),
  aggregateKey: z.string().min(1).max(256),
  state: z.enum(OUTBOX_ENTRY_STATES),
  heldReason: z.enum(OUTBOX_HELD_REASONS).optional(),
  expiredOutcome: z.enum(OUTBOX_EXPIRED_OUTCOMES).optional(),
  attempts: z.int().min(0).max(OUTBOX_MAX_ATTEMPTS),
  firstAttemptAt: timestamp().optional(),
  nextAttemptAt: timestamp().optional(),
  relayReceipt: relayReceiptSchema.optional(),
  receiptHistory: z.array(relayReceiptSchema).max(16).optional(),
  transportAcknowledgedAt: timestamp().optional(),
  exportedAt: timestamp().optional(),
  peerAckCid: z.string().min(1).max(128).optional(),
  peerAcceptedAt: timestamp().optional(),
  failureReason: z.enum(OUTBOX_FAILURE_REASONS).optional(),
  lastError: outboxErrorDetailSchema.optional(),
  supersedes: strictObject({ entryId: uuidv7String(), cid: z.string().min(1).max(128) }).optional(),
  supersededBy: uuidv7String().optional(),
  discardReason: z.enum(OUTBOX_DISCARD_REASONS).optional(),
  createdAt: timestamp(),
  expiresAt: timestamp(),
  updatedAt: timestamp(),
});
export type OutboxEntry = z.output<typeof outboxEntrySchema>;

export const outboxMetaSchema = strictObject({
  key: z.string().min(1).max(160),
  value: z.unknown(),
  updatedAt: timestamp(),
});
export type OutboxMetaRecord = z.output<typeof outboxMetaSchema>;

export function padOutboxSeq(seq: number): string {
  return String(seq).padStart(12, '0');
}

export const outboxEntryRepo = defineRepo({
  type: 'platform.outbox_entry',
  schema: outboxEntrySchema,
  indexes: {
    seq: (d) => padOutboxSeq(d.seq),
    destStateSeq: (d) => `${d.destination}\u0001${d.state}\u0001${padOutboxSeq(d.seq)}`,
    principalState: (d) => `${d.principal}\u0001${d.state}`,
    aggregateSeq: (d) => `${d.aggregateKey}\u0001${padOutboxSeq(d.seq)}`,
  },
});

export const outboxMetaRepo = defineRepo({
  type: 'platform.outbox_meta',
  schema: outboxMetaSchema,
  indexes: {
    key: (d) => d.key,
  },
});

// ------------------------------------------------------------------ command & query schemas (11 ops)

export const enqueueOutboxInput = strictObject({
  destination: z.string().min(1).max(256),
  destinationDescriptor: destinationDescriptorSchema.optional(),
  needsPeerAck: z.boolean().optional(),
  kind: z.enum(OUTBOX_KINDS),
  payload: z.unknown(),
  statementSchema: z.string().min(1).max(128).optional(),
  recipientDid: decodableDid().optional(),
  idempotencyKey: z.string().max(64).optional(),
  expectedRevision: z.int().min(0).optional(),
  resourceId: z.string().min(1).max(256).optional(),
  aggregateKey: z.string().min(1).max(256),
});
export type EnqueueOutboxInput = z.input<typeof enqueueOutboxInput>;

export const enqueueOutboxOutput = strictObject({
  entryId: uuidv7String(),
  seq: z.int().min(1),
  cid: z.string().min(1).max(128),
  expiresAt: timestamp(),
});
export type EnqueueOutboxOutput = z.output<typeof enqueueOutboxOutput>;

export const deliverOutboxInput = strictObject({
  entryId: uuidv7String().optional(),
  destination: z.string().min(1).max(256).optional(),
});
export type DeliverOutboxInput = z.input<typeof deliverOutboxInput>;

export const deliverOutboxOutput = strictObject({
  sent: z.int().min(0),
  transportAcknowledged: z.int().min(0),
  completed: z.int().min(0),
  peerAccepted: z.int().min(0),
  pending: z.int().min(0),
  held: z.int().min(0),
  conflict: z.int().min(0),
  failed: z.int().min(0),
  frozenRelays: z.array(z.string().max(64)).max(100),
});
export type DeliverOutboxOutput = z.output<typeof deliverOutboxOutput>;

export const exportDirectOutboxInput = strictObject({
  entryId: uuidv7String(),
  format: z.enum(['qr', 'file']),
});
export type ExportDirectOutboxInput = z.input<typeof exportDirectOutboxInput>;

export const exportDirectOutboxOutput = strictObject({
  entryId: uuidv7String(),
  state: z.literal('prepared'),
  exportedAt: timestamp(),
  bytes: z.string().max(2_097_152),
  frames: z.array(z.string().max(4096)).max(1024).optional(),
});
export type ExportDirectOutboxOutput = z.output<typeof exportDirectOutboxOutput>;

export const recordPeerAckOutboxInput = strictObject({
  entryId: uuidv7String(),
  ackCid: z.string().min(1).max(128),
  coveredCid: z.string().min(1).max(128).optional(),
  verification: strictObject({
    signerDid: decodableDid(),
    keyId: z.string().min(1).max(160),
    keyStatus: z.enum(['active', 'revoked', 'unknown']),
    checkedAt: timestamp(),
  }),
});
export type RecordPeerAckOutboxInput = z.input<typeof recordPeerAckOutboxInput>;

export const recordPeerAckOutboxOutput = strictObject({
  entryId: uuidv7String(),
  state: z.literal('peer_accepted'),
});
export type RecordPeerAckOutboxOutput = z.output<typeof recordPeerAckOutboxOutput>;

export const resolveOutboxInput = strictObject({
  entryId: uuidv7String(),
  resolution: z.enum(['rebase', 'retry', 'reroute']),
  newDestination: z.string().min(1).max(256).optional(),
  newDescriptor: destinationDescriptorSchema.optional(),
  newPayload: z.unknown().optional(),
  newCid: z.string().min(1).max(128).optional(),
  newExpectedRevision: z.int().min(0).optional(),
  cause: z.enum(['user', 'recipient_moved']).optional(),
});
export type ResolveOutboxInput = z.input<typeof resolveOutboxInput>;

export const resolveOutboxOutput = strictObject({
  entryId: uuidv7String(),
  state: z.enum(OUTBOX_ENTRY_STATES),
  newEntryId: uuidv7String().optional(),
});
export type ResolveOutboxOutput = z.output<typeof resolveOutboxOutput>;

export const discardOutboxInput = strictObject({
  entryId: uuidv7String(),
});
export type DiscardOutboxInput = z.input<typeof discardOutboxInput>;

export const discardOutboxOutput = strictObject({
  entryId: uuidv7String(),
  state: z.literal('discarded'),
});
export type DiscardOutboxOutput = z.output<typeof discardOutboxOutput>;

export const requestPersistenceInput = strictObject({});
export type RequestPersistenceInput = z.input<typeof requestPersistenceInput>;

export const requestPersistenceOutput = strictObject({
  persisted: z.boolean(),
});
export type RequestPersistenceOutput = z.output<typeof requestPersistenceOutput>;

export const recordExportInput = strictObject({
  exportedAt: timestamp(),
  sha256: z.string().max(64).refine((v) => HEX_DIGEST_RE.test(v), { params: { code: 'INVALID_HEX_DIGEST' } }),
});
export type RecordExportInput = z.input<typeof recordExportInput>;

export const recordExportOutput = strictObject({
  lastExportAt: timestamp(),
});
export type RecordExportOutput = z.output<typeof recordExportOutput>;

export const listOutboxInput = strictObject({
  destination: z.string().min(1).max(256).optional(),
  state: z.enum(['unsent', 'conflict', 'failed', 'all']).default('all'),
  limit: z.int().min(1).max(OUTBOX_MAX_ENTRIES).default(OUTBOX_MAX_ENTRIES),
});
export type ListOutboxInput = z.input<typeof listOutboxInput>;

export const listOutboxOutput = strictObject({
  items: z.array(outboxEntrySchema).max(OUTBOX_MAX_ENTRIES),
});
export type ListOutboxOutput = z.output<typeof listOutboxOutput>;

export const countByStateOutboxInput = strictObject({
  aggregateKey: z.string().min(1).max(256).optional(),
});
export type CountByStateOutboxInput = z.input<typeof countByStateOutboxInput>;

export const countByStateOutboxOutput = strictObject({
  prepared: z.int().min(0),
  held: z.int().min(0),
  sending: z.int().min(0),
  transportAcknowledged: z.int().min(0),
  completed: z.int().min(0),
  peerAccepted: z.int().min(0),
  conflict: z.int().min(0),
  failed: z.int().min(0),
  expiredUnsent: z.int().min(0),
  expiredUnconfirmed: z.int().min(0),
  expiringWithin24h: z.int().min(0),
});
export type CountByStateOutboxOutput = z.output<typeof countByStateOutboxOutput>;

export const getStorageStatusInput = strictObject({});
export type GetStorageStatusInput = z.input<typeof getStorageStatusInput>;

export const getStorageStatusOutput = strictObject({
  persisted: z.boolean(),
  usageBytes: z.int().min(0),
  quotaBytes: z.int().min(0),
  usageRatio: z.number().min(0),
  lastExportAt: timestamp().optional(),
  exportAgeDays: z.number().min(0).optional(),
  exportOverdueThresholdDays: z.union([z.literal(7), z.literal(30)]),
  exportOverdue: z.boolean(),
  evictionRisk: z.boolean(),
  markerOk: z.boolean(),
});
export type GetStorageStatusOutput = z.output<typeof getStorageStatusOutput>;

export const outboxDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.object({ requestId: z.string().max(512).optional(), did: z.string().max(128).optional() }),
);

// ------------------------------------------------------------------ field classifications (F10.S02.M02)

export interface OutboxFieldClassification {
  readonly class: 'P0' | 'P1' | 'P2' | 'P3' | 'P4';
  readonly redact?: 'drop' | 'hash' | 'truncate';
}

export type OutboxClassificationMap = Readonly<Record<string, OutboxFieldClassification>>;

export const OUTBOX_ENTRY_FIELD_CLASSIFICATION: OutboxClassificationMap = Object.freeze({
  id: { class: 'P1' },
  tenantId: { class: 'P1' },
  principal: { class: 'P2' },
  destination: { class: 'P2' },
  destinationDescriptor: { class: 'P2' },
  seq: { class: 'P1' },
  kind: { class: 'P1' },
  statementSchema: { class: 'P1' },
  privacyClass: { class: 'P1' },
  acknowledger: { class: 'P1' },
  recipientDid: { class: 'P2' },
  cid: { class: 'P1' },
  payload: { class: 'P2', redact: 'drop' },
  payloadBytes: { class: 'P1' },
  sentDigest: { class: 'P1' },
  idempotencyKey: { class: 'P1' },
  expectedRevision: { class: 'P1' },
  resourceId: { class: 'P1' },
  replaySafety: { class: 'P1' },
  aggregateKey: { class: 'P1' },
  state: { class: 'P1' },
  heldReason: { class: 'P1' },
  expiredOutcome: { class: 'P1' },
  attempts: { class: 'P1' },
  firstAttemptAt: { class: 'P1' },
  nextAttemptAt: { class: 'P1' },
  relayReceipt: { class: 'P2' },
  receiptHistory: { class: 'P2' },
  transportAcknowledgedAt: { class: 'P1' },
  exportedAt: { class: 'P1' },
  peerAckCid: { class: 'P1' },
  peerAcceptedAt: { class: 'P1' },
  failureReason: { class: 'P1' },
  lastError: { class: 'P1' },
  supersedes: { class: 'P1' },
  supersededBy: { class: 'P1' },
  discardReason: { class: 'P1' },
  createdAt: { class: 'P1' },
  expiresAt: { class: 'P1' },
  updatedAt: { class: 'P1' },
});

export function isContentCidFormat(v: string): boolean {
  return CONTENT_CID_RE.test(v);
}

export const OUTBOX_META_KEYS = {
  seqCounter: 'seqCounter',
  storageMarker: 'storageMarker',
  lastExportAt: 'lastExportAt',
  relayViewPrefix: 'relayView:',
} as const;

export const outboxSummaryLineSchema = strictObject({
  countsByState: z.record(z.string().max(64), z.int().min(0)),
  countsByDestination: z.record(z.string().max(256), z.int().min(0)),
  total: z.int().min(0),
});
export type OutboxSummaryLine = z.output<typeof outboxSummaryLineSchema>;

export const outboxNoteSchema = boundedString({ max: 200 });
