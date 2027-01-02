// F11.S02.M01 Outbound Delivery & Sync (PS-088): domain entities, state machine, and events.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  z,
  type ReadRepo,
  type StoredRecord,
} from '@classrup/kernel';
import { relayReceiptSchema } from '../../protocol/records/index.ts';

export const DELIVERY_MODULE = 'F11.S02.M01';
export const OUTBOX_ENTRY_TTL_MS = 7 * 86_400_000;
export const OUTBOX_MAX_ACTIVE_PER_PEER = 50_000;
export const OUTBOX_MAX_ACTIVE_PER_HOSTED_VAULT = 5_000;
export const DELIVERY_INDEX_MIN_RETENTION_MS = 180 * 86_400_000;

export const OUTBOX_KINDS = ['record', 'tombstone', 'control'] as const;
export type OutboxEntryKind = (typeof OUTBOX_KINDS)[number];
export const OUTBOX_DEST_KINDS = ['peer_relay', 'selected_relay', 'recipient_mailbox'] as const;
export type OutboxDestinationKind = (typeof OUTBOX_DEST_KINDS)[number];
export const OUTBOX_STATES = [
  'prepared',
  'transport_acknowledged',
  'delivered',
  'peer_accepted',
  'paused',
  'failed',
  'cancelled',
] as const;
export type OutboxState = (typeof OUTBOX_STATES)[number];
export const OUTBOX_PAUSED_REASONS = ['peer_suspended', 'flag_off', 'federation_killed'] as const;
export type OutboxPausedReason = (typeof OUTBOX_PAUSED_REASONS)[number];
export const DELIVERY_FAILURE_REASONS = [
  'timeout',
  'unreachable',
  'server_error',
  'rejected',
  'retry_exhausted',
  'expired',
  'receipt_equivocation',
] as const;
export type DeliveryFailureReason = (typeof DELIVERY_FAILURE_REASONS)[number];

export const outboxDestinationSchema = z.strictObject({
  kind: z.enum(OUTBOX_DEST_KINDS),
  relayId: z.string().min(1).max(200),
  recipientDid: z.string().min(8).max(200).optional(),
  mailboxId: z.string().min(1).max(200).optional(),
});
export type OutboxDestination = z.output<typeof outboxDestinationSchema>;

export const peerOutboxRecordSchema = z.strictObject({
  id: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  cid: z.string().min(1).max(200),
  kind: z.enum(OUTBOX_KINDS),
  destinationKind: z.enum(OUTBOX_DEST_KINDS),
  destinationId: z.string().min(1).max(256),
  audience: z.enum(['public', 'participants']),
  recipientDid: z.string().min(8).max(200).optional(),
  state: z.enum(OUTBOX_STATES),
  pausedReason: z.enum(OUTBOX_PAUSED_REASONS).optional(),
  attempts: z.int().min(0),
  roundsCompleted: z.int().min(0).max(5),
  nextAttemptAt: timestamp().optional(),
  lastErrorCode: z.string().max(128).optional(),
  sentDigest: z.string().max(200).optional(),
  transportReceipt: z
    .strictObject({
      receipt: relayReceiptSchema,
      outcome: z.string().min(1).max(64),
    })
    .optional(),
  receiptHistory: z.array(z.unknown()).max(5).optional(),
  ackCid: z.string().max(200).optional(),
  expiresAt: timestamp(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type PeerOutboxRecord = z.output<typeof peerOutboxRecordSchema>;

export const deliveryIndexRecordSchema = z.strictObject({
  id: z.string().min(1).max(256),
  cid: z.string().min(1).max(200),
  destinationId: z.string().min(1).max(256),
  deliveredAt: timestamp().optional(),
  pulledAt: timestamp().optional(),
  retainUntil: timestamp(),
});
export type DeliveryIndexRecord = z.output<typeof deliveryIndexRecordSchema>;

export const circuitStateRecordSchema = z.strictObject({
  destinationId: z.string().min(1).max(256),
  status: z.enum(['closed', 'open', 'half_open']),
  consecutiveFailures: z.int().min(0),
  halfOpenSuccesses: z.int().min(0),
  openedAtMs: z.int().min(0).optional(),
  nextProbeAtMs: z.int().min(0).optional(),
});
export type CircuitStateRecord = z.output<typeof circuitStateRecordSchema>;

export const peerOutboxRepo = defineRepo({
  type: 'federation.peer_outbox',
  schema: peerOutboxRecordSchema,
  indexes: {
    state: (d) => d.state,
    destinationId: (d) => d.destinationId,
    cid: (d) => d.cid,
    destState: (d) => `${d.destinationId}|${d.state}`,
  },
});

export const deliveryIndexRepo = defineRepo({
  type: 'federation.delivery_index',
  schema: deliveryIndexRecordSchema,
  indexes: {
    cid: (d) => d.cid,
    destinationId: (d) => d.destinationId,
  },
});

export const circuitBreakerRepo = defineRepo({
  type: 'federation.circuit_breaker',
  schema: circuitStateRecordSchema,
  indexes: {},
});

export const peerOutboxMachine = defineMachine({
  initial: 'prepared',
  terminal: ['delivered', 'peer_accepted', 'failed', 'cancelled'],
  transitions: [
    { from: 'prepared', to: 'transport_acknowledged', on: 'ack_transport' },
    { from: 'prepared', to: 'delivered', on: 'deliver' },
    { from: 'prepared', to: 'failed', on: 'fail' },
    { from: 'prepared', to: 'paused', on: 'pause' },
    { from: 'prepared', to: 'cancelled', on: 'cancel' },
    { from: 'transport_acknowledged', to: 'delivered', on: 'deliver' },
    { from: 'transport_acknowledged', to: 'peer_accepted', on: 'ack_peer' },
    { from: 'transport_acknowledged', to: 'prepared', on: 'restore_requeue' },
    { from: 'transport_acknowledged', to: 'failed', on: 'fail' },
    { from: 'transport_acknowledged', to: 'cancelled', on: 'cancel' },
    { from: 'paused', to: 'prepared', on: 'resume' },
    { from: 'paused', to: 'cancelled', on: 'cancel' },
  ],
});

export const deliveryFailedEvent = defineEvent(
  'federation.delivery.failed',
  1,
  'P2',
  z.strictObject({
    entryId: z.string(),
    cid: z.string(),
    destinationKind: z.enum(OUTBOX_DEST_KINDS),
    destinationId: z.string(),
    reason: z.enum(DELIVERY_FAILURE_REASONS),
    code: z.string().optional(),
    attempts: z.int().min(0),
    receiptSeen: z.boolean(),
  }),
);

export function canonicalDestinationId(dest: OutboxDestination): string {
  if (dest.kind === 'recipient_mailbox') {
    return `${dest.relayId}/mailbox/${dest.mailboxId ?? ''}`;
  }
  return dest.relayId;
}

export function collectAllOutboxEntries(
  repo: ReadRepo<PeerOutboxRecord, 'state' | 'destinationId' | 'cid' | 'destState'>,
): StoredRecord<PeerOutboxRecord>[] {
  const out: StoredRecord<PeerOutboxRecord>[] = [];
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
