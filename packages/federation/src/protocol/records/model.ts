// F11.S01.M02 Federated Record Store & Verification Pipeline (PS-084): entities, state machines, events, ingest registry.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  z,
  type ReadRepo,
  type StoredRecord,
} from '@classrup/kernel';
import type { ProtocolEnvelope } from '../signatures/index.ts';

export const RECORDS_MODULE = 'F11.S01.M02';
export const RECORDS_MAX_BATCH_ENVELOPES = 100;
export const RECORDS_MAX_BATCH_BYTES = 4_194_304;
export const RECORDS_MAX_PARTICIPANTS_BYTES = 12_288;
export const RECORDS_MAX_FUTURE_SKEW_MS = 10 * 60_000;
export const RECORDS_PENDING_TOMBSTONE_ISSUER_CAP = 50;
export const RECORDS_PENDING_TOMBSTONE_TENANT_CAP = 1_000;
export const RECORDS_TOMBSTONE_MIN_RETENTION_MS = 180 * 86_400_000;
export const RECORDS_QUARANTINE_TTL_MS = 30 * 86_400_000;
export const RECORDS_SIGNER_DOC_BUFFER_MS = 24 * 3_600_000;
export const RECORDS_PENDING_SUBJECT_TTL_MS = 7 * 86_400_000;
export const RECORDS_MAX_PENDING_SUBJECT_PER_AUTHOR = 500;
export const RECORDS_MAX_STATEMENT_OF_REASONS_CP = 2000;
export const RECORDS_MAX_VIA_RELAYS = 5;
export const RECORDS_MAX_REJECTIONS_EMITTED_PER_BATCH = 20;

export const RECORD_AUDIENCES = ['public', 'participants', 'relay'] as const;
export type RecordAudience = (typeof RECORD_AUDIENCES)[number];
export const RECORD_SOURCE_KINDS = ['local', 'hosted_device', 'peer_relay', 'mailbox', 'direct', 'import'] as const;
export type RecordSourceKind = (typeof RECORD_SOURCE_KINDS)[number];
export const RECORD_STATUSES = [
  'received',
  'buffered',
  'held_on_fork',
  'accepted',
  'hidden',
  'quarantined',
  'rejected',
  'dropped',
  'tombstoned',
] as const;
export type FederatedRecordStatus = (typeof RECORD_STATUSES)[number];
export const RECORD_STATUS_REASONS = [
  'chain_gap',
  'fork',
  'commitment_conflict',
  'signer_role_invalid',
  'signer_key_revoked',
  'signer_doc_unknown',
  'subject_unknown',
  'unregistered_type',
  'owner_refused',
  'blocked',
  'blocked_party',
  'hidden_by_rule',
  'peer_suspended',
  'conflict_limit',
  'tombstoned',
  'superseded',
  'operator_dropped',
  'discarded',
  'quarantine_expired',
] as const;
export type FederatedRecordStatusReason = (typeof RECORD_STATUS_REASONS)[number];

export const TOMBSTONE_KINDS = ['tombstone', 'relay_removal'] as const;
export type TombstoneKind = (typeof TOMBSTONE_KINDS)[number];
export const TOMBSTONE_ISSUER_KINDS = ['author', 'origin_relay'] as const;
export type TombstoneIssuerKind = (typeof TOMBSTONE_ISSUER_KINDS)[number];
export const AUTHOR_TOMBSTONE_REASONS = ['owner_withdrawn', 'account_deleted', 'listing_expired'] as const;
export const ADVISORY_REMOVAL_REASONS = ['moderation_removed', 'legal'] as const;
export const ALL_TOMBSTONE_REASONS = [...AUTHOR_TOMBSTONE_REASONS, ...ADVISORY_REMOVAL_REASONS] as const;
export type TombstoneReason = (typeof ALL_TOMBSTONE_REASONS)[number];
export const TOMBSTONE_STATUSES = ['received', 'pending_target', 'applied', 'advisory', 'rejected', 'expired'] as const;
export type TombstoneStatus = (typeof TOMBSTONE_STATUSES)[number];

export const recordRecipientSchema = z.strictObject({
  did: z.string().min(8).max(200),
  relayId: z.string().min(1).max(200),
  mailboxId: z.string().min(1).max(200),
});
export type RecordRecipient = z.output<typeof recordRecipientSchema>;

export const recordVerificationSchema = z.strictObject({
  signerDid: z.string().min(8).max(200),
  keyId: z.string().min(1).max(200),
  keyStatus: z.enum(['active', 'revoked', 'unknown']),
  checkedAt: timestamp(),
});
export type RecordVerificationFact = z.output<typeof recordVerificationSchema>;

export const relayReceiptSchema = z.strictObject({
  relayId: z.string().min(1).max(200),
  keyId: z.string().min(1).max(200),
  destination: z.string().min(1).max(200),
  digest: z.string().min(1).max(200),
  cid: z.string().max(200).optional(),
  receivedAt: timestamp(),
  epoch: z.int().min(0),
  seq: z.int().min(0),
  sig: z.string().min(1).max(200),
});
export type RelayReceipt = z.output<typeof relayReceiptSchema>;

export const federatedRecordSchema = z.strictObject({
  id: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  cid: z.string().min(1).max(200),
  audience: z.enum(RECORD_AUDIENCES),
  recipients: z.array(recordRecipientSchema).max(20).optional(),
  type: z.string().min(1).max(200),
  author: z.string().min(8).max(200),
  signerKey: z.string().min(8).max(200),
  stream: z.string().min(1).max(64),
  seq: z.int().min(1),
  prev: z.string().max(200).optional(),
  chainAnchor: z.boolean(),
  anchoredAt: timestamp().optional(),
  chainGap: z.boolean(),
  recordKey: z.string().max(200).optional(),
  version: z.int().min(0).optional(),
  subjectKey: z.string().max(256).optional(),
  promiseDigest: z.string().max(200).optional(),
  envelope: z.unknown().optional(),
  sourceKind: z.enum(RECORD_SOURCE_KINDS),
  receivedFromRelay: z.string().max(200).optional(),
  receivedAt: timestamp(),
  via: z.array(z.string().max(200)).max(RECORDS_MAX_VIA_RELAYS),
  verifiedAt: timestamp(),
  claimedAt: timestamp(),
  relayReceipts: z.array(relayReceiptSchema).max(32).optional(),
  subjectRef: z.string().max(256).optional(),
  ingestedAt: timestamp().optional(),
  verification: recordVerificationSchema.optional(),
  signerKeyMarker: z.enum(['signed_during_claimed_compromise', 'signer_later_revoked']).optional(),
  signerRole: z.string().max(128).optional(),
  status: z.enum(RECORD_STATUSES),
  statusReason: z.enum(RECORD_STATUS_REASONS).optional(),
  hiddenByRuleIds: z.array(z.string().max(128)).max(128).optional(),
  relayRemovals: z
    .array(z.strictObject({ relayId: z.string(), tombstoneCid: z.string(), reasonCode: z.string() }))
    .max(64)
    .optional(),
  ackCid: z.string().max(200).optional(),
  bufferedUntil: timestamp().optional(),
  supersededBy: z.string().max(128).optional(),
  purgedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type FederatedRecord = z.output<typeof federatedRecordSchema>;

export const tombstoneRecordSchema = z.strictObject({
  id: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  cid: z.string().min(1).max(200),
  kind: z.enum(TOMBSTONE_KINDS),
  targetCid: z.string().max(200).optional(),
  targetRecordKey: z.string().max(200).optional(),
  author: z.string().min(8).max(200),
  signerKey: z.string().min(8).max(200),
  issuerKind: z.enum(TOMBSTONE_ISSUER_KINDS),
  targetAuthor: z.string().max(200).optional(),
  relayId: z.string().max(200).optional(),
  reason: z.enum(ALL_TOMBSTONE_REASONS),
  statementOfReasons: z.string().max(8000).optional(),
  envelope: z.unknown(),
  status: z.enum(TOMBSTONE_STATUSES),
  pendingUntil: timestamp().optional(),
  appliedAt: timestamp().optional(),
  stubUntil: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type TombstoneRecord = z.output<typeof tombstoneRecordSchema>;

export const rejectionLogSchema = z.strictObject({
  id: z.string().min(1).max(128),
  cidPrefix: z.string().max(16),
  sourceKind: z.enum(RECORD_SOURCE_KINDS),
  peerId: z.string().max(200).optional(),
  code: z.string().min(1).max(128),
  at: timestamp(),
});
export type RejectionLogEntry = z.output<typeof rejectionLogSchema>;

export const chainHeadRecordSchema = z.strictObject({
  author: z.string().min(8).max(200),
  signerKey: z.string().min(8).max(200),
  stream: z.string().min(1).max(64),
  seq: z.int().min(1),
  cid: z.string().min(1).max(200),
  anchored: z.boolean(),
  anchoredAt: timestamp(),
  forkCids: z.array(z.string()).default([]),
  conflictSeqs: z.array(z.int()).default([]),
});
export type ChainHeadRecord = z.output<typeof chainHeadRecordSchema>;

export const federatedRecordRepo = defineRepo({
  type: 'federation.record',
  schema: federatedRecordSchema,
  indexes: {
    cid: (d) => d.cid,
    author: (d) => d.author,
    status: (d) => d.status,
    authorRecordKey: (d) => (d.recordKey !== undefined ? `${d.author}:${d.recordKey}` : null),
  },
});

export const tombstoneRepo = defineRepo({
  type: 'federation.tombstone',
  schema: tombstoneRecordSchema,
  indexes: {
    cid: (d) => d.cid,
    targetCid: (d) => d.targetCid ?? null,
    author: (d) => d.author,
    status: (d) => d.status,
  },
});

export const rejectionLogRepo = defineRepo({
  type: 'federation.rejection',
  schema: rejectionLogSchema,
  indexes: {
    peerId: (d) => d.peerId ?? null,
    code: (d) => d.code,
    at: (d) => d.at,
  },
});

export const chainHeadRepo = defineRepo({
  type: 'federation.chain_head',
  schema: chainHeadRecordSchema,
  indexes: {
    author: (d) => d.author,
  },
});

export const recordMachine = defineMachine({
  initial: 'received',
  terminal: ['rejected', 'dropped', 'tombstoned'],
  transitions: [
    { from: 'received', to: 'accepted', on: 'accept' },
    { from: 'received', to: 'hidden', on: 'hide' },
    { from: 'received', to: 'buffered', on: 'buffer' },
    { from: 'received', to: 'held_on_fork', on: 'hold_on_fork' },
    { from: 'received', to: 'quarantined', on: 'quarantine' },
    { from: 'received', to: 'rejected', on: 'reject' },
    { from: 'received', to: 'dropped', on: 'drop' },
    { from: 'buffered', to: 'accepted', on: 'accept' },
    { from: 'buffered', to: 'quarantined', on: 'quarantine' },
    { from: 'buffered', to: 'dropped', on: 'drop' },
    { from: 'buffered', to: 'held_on_fork', on: 'hold_on_fork' },
    { from: 'held_on_fork', to: 'accepted', on: 'accept' },
    { from: 'held_on_fork', to: 'dropped', on: 'drop' },
    { from: 'accepted', to: 'quarantined', on: 'quarantine' },
    { from: 'accepted', to: 'hidden', on: 'hide' },
    { from: 'accepted', to: 'tombstoned', on: 'tombstone' },
    { from: 'accepted', to: 'dropped', on: 'drop' },
    { from: 'hidden', to: 'accepted', on: 'unhide' },
    { from: 'hidden', to: 'tombstoned', on: 'tombstone' },
    { from: 'hidden', to: 'dropped', on: 'drop' },
    { from: 'quarantined', to: 'accepted', on: 'release' },
    { from: 'quarantined', to: 'dropped', on: 'discard' },
  ],
});

export const tombstoneMachine = defineMachine({
  initial: 'received',
  terminal: ['rejected', 'expired'],
  transitions: [
    { from: 'received', to: 'applied', on: 'apply' },
    { from: 'received', to: 'pending_target', on: 'defer' },
    { from: 'received', to: 'advisory', on: 'record_advisory' },
    { from: 'received', to: 'rejected', on: 'reject' },
    { from: 'pending_target', to: 'applied', on: 'apply' },
    { from: 'pending_target', to: 'rejected', on: 'reject' },
    { from: 'pending_target', to: 'expired', on: 'expire' },
    { from: 'applied', to: 'expired', on: 'expire' },
    { from: 'advisory', to: 'expired', on: 'expire' },
  ],
});

export const recordAcceptedEvent = defineEvent(
  'federation.record.accepted',
  1,
  'P2',
  z.strictObject({
    recordId: z.string(),
    cid: z.string(),
    type: z.string(),
    author: z.string(),
    signerKey: z.string(),
    stream: z.string(),
    seq: z.int(),
    audience: z.enum(RECORD_AUDIENCES),
    recipients: z.array(recordRecipientSchema).optional(),
    sourceKind: z.enum(RECORD_SOURCE_KINDS),
    receivedFromRelay: z.string().optional(),
    local: z.boolean(),
    chainGap: z.boolean(),
    recordKey: z.string().optional(),
    version: z.int().optional(),
    supersededRecordId: z.string().optional(),
    verification: recordVerificationSchema,
  }),
);

export const recordRejectedEvent = defineEvent(
  'federation.record.rejected',
  1,
  'P1',
  z.strictObject({
    cidPrefix: z.string(),
    sourceKind: z.enum(RECORD_SOURCE_KINDS),
    peerId: z.string().optional(),
    code: z.string(),
    reason: z.string(),
    suppressedCount: z.int().optional(),
  }),
);

export const tombstoneAppliedEvent = defineEvent(
  'federation.tombstone.applied',
  1,
  'P0',
  z.strictObject({
    tombstoneId: z.string(),
    tombstoneCid: z.string(),
    kind: z.enum(TOMBSTONE_KINDS),
    issuerKind: z.enum(TOMBSTONE_ISSUER_KINDS),
    advisory: z.boolean(),
    relayId: z.string().optional(),
    targetCid: z.string().optional(),
    targetRecordKey: z.string().optional(),
    targetAuthor: z.string().optional(),
    author: z.string(),
    signerKey: z.string(),
    reason: z.enum(ALL_TOMBSTONE_REASONS),
    stubUntil: timestamp().optional(),
  }),
);

export interface StatementIngestProvenance {
  readonly recordId: string;
  readonly cid: string;
  readonly receivedAt: string;
  readonly sourceKind: RecordSourceKind;
  readonly receivedFromRelay?: string;
  readonly relayReceipts?: readonly RelayReceipt[];
  readonly verification: RecordVerificationFact;
}

export type StatementIngestResult =
  | { readonly kind: 'ok' }
  | { readonly kind: 'pending'; readonly subjectRef: string }
  | { readonly kind: 'refused'; readonly code: string };

export interface StatementIngestPort {
  readonly types: readonly string[];
  ingest(envelope: ProtocolEnvelope, provenance: StatementIngestProvenance): Promise<StatementIngestResult> | StatementIngestResult;
}

export interface StatementIngestRegistry {
  register(port: StatementIngestPort): void;
  lookup(type: string): StatementIngestPort | undefined;
  registeredTypes(): readonly string[];
}

export function createStatementIngestRegistry(): StatementIngestRegistry {
  const byType = new Map<string, StatementIngestPort>();
  return {
    register(port) {
      for (const type of port.types) byType.set(type, port);
    },
    lookup: (type) => byType.get(type),
    registeredTypes: () => [...byType.keys()].sort(),
  };
}

export function collectAllRecords(
  repo: ReadRepo<FederatedRecord, 'cid' | 'author' | 'status' | 'authorRecordKey'>,
): StoredRecord<FederatedRecord>[] {
  const out: StoredRecord<FederatedRecord>[] = [];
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

export function collectAllTombstones(
  repo: ReadRepo<TombstoneRecord, 'cid' | 'targetCid' | 'author' | 'status'>,
): StoredRecord<TombstoneRecord>[] {
  const out: StoredRecord<TombstoneRecord>[] = [];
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

export function chainHeadId(author: string, signerKey: string, stream: string): string {
  return `${author}|${signerKey}|${stream}`;
}
