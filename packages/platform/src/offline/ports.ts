// F15.S01.M01 Offline sync outbox: injected ports, OutboxPort, FederationTransportPort, storage persistence & F10 privacy ports.
import type { Actor, AppError, Clock, IdGen, Result, WriteScope } from '@classrup/kernel';
import type {
  DestinationDescriptor,
  EnqueueOutboxInput,
  EnqueueOutboxOutput,
  OutboxClassificationMap,
  OutboxEntry,
  OutboxPrivacyClass,
  OutboxReplaySafety,
  OutboxSummaryLine,
  RelayKeyEntry,
  RelayKeyHistory,
  RelayReceipt,
  RelayRestoreAnnouncement,
} from './schema.ts';

export const OUTBOX_PORTS = {
  /** F11.S01.M01 statement registry (audience, privacy class, acknowledger). */
  statementRegistry: 'platform.outbox.statement_registry',
  /** Registered deliveryEligible relay commands with declared replay safety (V12). */
  relayCommandRegistry: 'platform.outbox.relay_command_registry',
  /** F10.S02.M02 field classifier checking P3/P4 or unclassified payload fields (V11). */
  fieldClassifier: 'platform.outbox.field_classifier',
  /** F11.S02.M01 FederationTransportPort registered by inverted registration at composition. */
  federationTransport: 'platform.outbox.federation_transport',
  /** Relay command transport for relay_command entries (or statements without federation adapter). */
  relayTransport: 'platform.outbox.relay_transport',
  /** Cryptographic receipt & restore announcement verifier (V14, V16). */
  receiptVerifier: 'platform.outbox.receipt_verifier',
  /** Relay key history & restore announcements source (/.well-known/classrup-relay.json). */
  relayMetadata: 'platform.outbox.relay_metadata',
  /** Verified peer acknowledgement store lookup (V09 coveredCid check). */
  ackStore: 'platform.outbox.ack_store',
  /** Owning-module rebase signer invoked by platform.outbox.resolve(resolution: 'rebase'). */
  rebase: 'platform.outbox.rebase',
  /** Read-back verifier for late (>23 h) relay_command replay with replaySafety: 'read_back' (V13). */
  readBack: 'platform.outbox.read_back',
  /** Local limits provider (overrides reading LocalSettings directly if wired). */
  localLimits: 'platform.outbox.local_limits',
  /** User-selected relay allowlist (V05). */
  selectedRelays: 'platform.outbox.selected_relays',
  /** Recipient mailbox public keys lookup for P2 E2EE envelope recipient check (V10). */
  recipientMailboxKeys: 'platform.outbox.recipient_mailbox_keys',
  /** Cross-tab Web Lock provider (navigator.locks 'classrup-outbox-replay'). */
  webLock: 'platform.outbox.web_lock',
  /** Browser navigator.storage persistence & estimate adapter. */
  storagePersistence: 'platform.outbox.storage_persistence',
  /** Local UI BroadcastChannel ('classrup-outbox') notification sink. */
  broadcast: 'platform.outbox.broadcast',
  /** Shared OutboxRuntime (local counters, diagnostic ring buffer, random source). */
  runtime: 'platform.outbox.runtime',
} as const;

export interface StatementRegistryEntry {
  readonly schema: string;
  readonly audience: 'public' | 'participants';
  readonly privacyClass: 'P0' | 'P1' | 'P2' | 'P3' | 'P4';
}

export interface StatementRegistryPort {
  entryFor(schema: string): StatementRegistryEntry | undefined;
}

export interface RelayCommandRegistration {
  readonly command: string;
  readonly deliveryEligible: boolean;
  readonly replaySafety?: Exclude<OutboxReplaySafety, 'statement_cid'> | undefined;
  readonly privacyClass: 'P0' | 'P1' | 'P2' | 'P3' | 'P4';
}

export interface RelayCommandRegistryPort {
  get(command: string): RelayCommandRegistration | undefined;
}

export interface OutboxFieldClassifierPort {
  classifyPayload(schemaOrCommand: string, payload: unknown): {
    readonly allowed: boolean;
    readonly forbiddenFields?: readonly string[] | undefined;
    readonly effectiveClass?: OutboxPrivacyClass | 'P3' | 'P4' | undefined;
  };
}

export interface OutboxSelectedRelaysPort {
  isSelected(relayId: string): boolean | Promise<boolean>;
}

export interface RecipientMailboxKeysPort {
  keysFor(recipientDid: string): readonly string[] | undefined | Promise<readonly string[] | undefined>;
}

export interface OutboxLocalLimitsPort {
  maxOutboxEntries(): number | Promise<number>;
}

export type TransportDeliveryOutcome =
  | { readonly outcome: 'receipt'; readonly receipt: RelayReceipt; readonly receiptOutcome?: 'accepted' | 'duplicate' | 'hidden' | 'quarantined' | undefined }
  | { readonly outcome: 'hold'; readonly code: string; readonly retryable: true }
  | { readonly outcome: 'conflict'; readonly code: string; readonly status?: number | undefined; readonly currentRevision?: number | undefined }
  | { readonly outcome: 'relay_rejected'; readonly code: string; readonly status?: number | undefined; readonly reasonCid?: string | undefined; readonly messageKey?: string | undefined }
  | { readonly outcome: 'error'; readonly code: string; readonly status: number; readonly retryable: boolean; readonly retryAfterMs?: number | undefined; readonly fields?: readonly { readonly path: string; readonly code: string }[] | undefined; readonly messageKey?: string | undefined };

export interface FederationTransportSendRequest {
  readonly entryId: string;
  readonly destination: string;
  readonly descriptor: DestinationDescriptor;
  readonly cid: string;
  readonly payload: unknown;
  readonly needsPeerAck: boolean;
  readonly sentDigest: string;
}

/** F11.S02.M01 transport adapter for federation statements (inverted registration). */
export interface FederationTransportPort {
  send(req: FederationTransportSendRequest): TransportDeliveryOutcome | Promise<TransportDeliveryOutcome>;
}

export interface RelayTransportSendRequest {
  readonly entryId: string;
  readonly destination: string;
  readonly kind: OutboxEntry['kind'];
  readonly cid: string;
  readonly idempotencyKey?: string | undefined;
  readonly expectedRevision?: number | undefined;
  readonly resourceId?: string | undefined;
  readonly payload: unknown;
  readonly sentDigest: string;
}

export interface RelayTransportPort {
  send(req: RelayTransportSendRequest): TransportDeliveryOutcome | Promise<TransportDeliveryOutcome>;
}

export interface ReceiptVerifierPort {
  verifyReceipt(receipt: RelayReceipt, key: RelayKeyEntry): boolean | Promise<boolean>;
  verifyRestoreAnnouncement?(announcement: RelayRestoreAnnouncement, key: RelayKeyEntry): boolean | Promise<boolean>;
}

export interface RelayMetadataPort {
  getKeyHistory(relayId: string): RelayKeyHistory | undefined | Promise<RelayKeyHistory | undefined>;
}

export interface AckStorePort {
  getCoveredCid(ackCid: string): string | undefined | Promise<string | undefined>;
}

export interface RebasePort {
  prepareRebase(entry: OutboxEntry): Result<{ readonly payload: unknown; readonly cid: string; readonly expectedRevision?: number | undefined }, AppError>
    | Promise<Result<{ readonly payload: unknown; readonly cid: string; readonly expectedRevision?: number | undefined }, AppError>>;
}

export interface ReadBackPort {
  isEffectAbsent(entry: OutboxEntry): boolean | Promise<boolean>;
}

export interface WebLockPort {
  withLock<T>(name: string, fn: () => Promise<T>): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false }>;
}

export interface StoragePersistencePort {
  persist(): boolean | Promise<boolean>;
  persisted(): boolean | Promise<boolean>;
  estimate(): { readonly usage: number; readonly quota: number } | Promise<{ readonly usage: number; readonly quota: number }>;
  /** Expected storage marker stored outside IndexedDB (e.g. localStorage/app config) to detect profile eviction. */
  expectedMarker?(): string | undefined | Promise<string | undefined>;
}

export interface OutboxBroadcastPort {
  post(message: { readonly type: string; readonly entryId?: string | undefined; readonly state?: string | undefined }): void;
}

export interface OutboxEnqueueContext {
  readonly tenantId: string;
  readonly actor: Actor;
  readonly clock: Clock;
  readonly ids: IdGen;
  readonly ports?: Readonly<Record<string, unknown>> | undefined;
}

/** Transactional outbox port called inside a domain command's storage.transaction(fn). */
export interface OutboxPort {
  enqueue(tx: WriteScope, ctx: OutboxEnqueueContext, input: EnqueueOutboxInput): Promise<Result<EnqueueOutboxOutput, AppError>>;
}

// ------------------------------------------------------------------ Pure F10 Privacy Port Interfaces

export interface OutboxExportSectionInfo {
  readonly name: string;
  readonly moduleId: string;
  readonly schemas: readonly string[];
  readonly media: boolean;
  readonly classifications: Readonly<Record<string, OutboxClassificationMap>>;
}

export interface OutboxExportLine {
  readonly schema: string;
  readonly record: OutboxSummaryLine;
}

export interface OutboxExportSectionPort {
  section(): OutboxExportSectionInfo;
  count(snapshot: { readonly tenantId: string }): Promise<number>;
  lines(snapshot: { readonly tenantId: string }, ctx: { readonly ownerDid: string }): AsyncIterable<OutboxExportLine>;
  importLines(
    lines: AsyncIterable<{ readonly schema: string; readonly record: unknown }>,
    ctx: { readonly dryRun: boolean; readonly ownerDid: string; readonly tenantId: string },
  ): Promise<{ readonly imported: number; readonly skippedInformational: number }>;
}

export interface OutboxDeletionPort {
  plan(ctx: { readonly requestId: string; readonly did: string; readonly keepEvidence: boolean }): {
    readonly moduleId: string;
    readonly willDelete: readonly string[];
    readonly willPseudonymize: readonly string[];
    readonly blockers: readonly { readonly kind: string; readonly ref: string; readonly counterparties: readonly string[] }[];
    readonly steps: readonly string[];
  };
  execute(ctx: { readonly requestId: string; readonly tenantId: string; readonly did?: string | undefined; readonly step: string }): Promise<{ readonly done: boolean; readonly counts: Readonly<Record<string, number>> }>;
  pseudonymize(ctx: { readonly requestId: string; readonly tenantId: string; readonly pseudonym: string }): { readonly count: number };
}

export interface OutboxRetentionPurgePort {
  kinds(): readonly { readonly kind: string; readonly class: 'RET-SHORT'; readonly anchorField: string }[];
  purge(q: { readonly kind: string; readonly olderThan: string; readonly limit?: number }): Promise<{ readonly purged: number; readonly erasedPayloads: number; readonly rolledUp: number; readonly skippedHeld: number }>;
  purgeSubject(q: { readonly subject: { readonly kind: 'author' | 'record' | 'mailbox'; readonly ref: string }; readonly limit?: number }): Promise<{ readonly purged: number; readonly sealed: number }>;
}
