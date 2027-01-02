// Injected ports of the relay inbox. Every port is required unless marked optional; a port that throws never widens
// what is accepted (the request or item fails as retryable).
import type { NonceStore, ProtocolEnvelope } from '../../protocol/signatures/index.ts';
import type { BufferedEnvelopeEntry, ChainHead, ChainKey, DedupVerifiedEnvelope } from '../dedup/index.ts';
import type { StatementAuthzPort } from '../ingest_gate/index.ts';

export interface RelayPeerQuota {
  readonly windowMs: number;
  readonly maxBatches: number;
  readonly maxEnvelopes: number;
}

/** One explicitly allowlisted peer relay. */
export interface RelayPeer {
  readonly relayId: string;
  /** Raw Ed25519 public key that signs this peer's HTTP requests. */
  readonly requestPublicKey: Uint8Array;
  /** Pinned did:key values this peer may sign relay-role statements with. */
  readonly statementKeys: readonly string[];
  readonly quota: RelayPeerQuota;
  /** Optional peer inbox URL (`.../fed/v1/inbox`) used for outbound relay-to-relay push sync. */
  readonly inboxUri?: string;
}

export interface PeerRegistryPort {
  /** Returns a peer only when it is explicitly allowlisted (opt-in); anything else is null. */
  findByKeyId(keyid: string): Promise<RelayPeer | null> | RelayPeer | null;
}

export interface PeerQuotaPort {
  /** Atomic: counts one batch of `envelopes` against the peer's window; false (and nothing counted) when over. */
  consume(relayId: string, envelopes: number, quota: RelayPeerQuota, nowMs: number): Promise<boolean> | boolean;
}

export interface InboxBlockSubject {
  readonly relayId: string;
  readonly author?: string;
  readonly signerKey?: string;
  readonly cid?: string;
  readonly type?: string;
}

export interface InboxBlocklistPort {
  /** Anything other than an exact `false` blocks. */
  isBlocked(subject: InboxBlockSubject): Promise<boolean> | boolean;
}

/** CAP-5/CAP-9: suspension is per relay. Anything other than an exact `false` counts as suspended. */
export interface InboxSuspensionPort {
  isSuspended(subjectDid: string, tenantScope: string): Promise<boolean> | boolean;
}

/** A key whose statements by `author` are no longer accepted from `effectiveFromMs` on. */
export interface InboxKeyRevocation {
  /** The revocation statement. */
  readonly cid: string;
  readonly author: string;
  /** did:key of the revoked key. */
  readonly revokedKey: string;
  readonly reason: string;
  readonly effectiveFromMs: number;
  readonly receivedAtMs: number;
  /** Statements that stay acceptable after an `account_deleted` revocation. */
  readonly finalCids: readonly string[];
}

export interface InboxClock {
  now(): number;
}

/** Display-only (FED-11): there is no canonical origin relay. */
export interface InboxProvenance {
  readonly receivedFromRelay: string;
  readonly via: readonly string[];
  readonly receivedAtMs: number;
}

export interface InboxRecord {
  readonly cid: string;
  readonly type: string;
  readonly author: string;
  readonly signerKey: string;
  readonly stream: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly createdAtMs: number;
  /** Subject key tombstones may name instead of a cid; absent for control statements. */
  readonly recordKey?: string;
  /** Only `accepted` records may be served to readers. */
  readonly status: 'accepted' | 'buffered' | 'tombstoned';
  readonly chainGap?: true;
  readonly provenance: InboxProvenance;
  /** Absent once the content has been purged; the stub keeps chain continuity. */
  readonly envelope?: ProtocolEnvelope;
}

export interface InboxChainState {
  readonly head: ChainHead | null;
  readonly forkCids: readonly string[];
  readonly conflictSeqs: readonly number[];
}

export interface InboxTombstone {
  readonly cid: string;
  readonly author: string;
  readonly signerKey: string;
  readonly stream: string;
  readonly seq: number;
  readonly createdAtMs: number;
  /** A cid or a record id, exactly as signed. */
  readonly target: string;
  readonly recordKey?: string;
  readonly reason: string;
  readonly receivedAtMs: number;
  readonly retainUntilMs: number;
  /** Set while the target has not arrived (`pending_target`): counts against the V17 caps and lasts 180 days. */
  readonly pendingTarget?: true;
  /** Signed evidence, kept so the relay can re-serve the tombstone for the whole retention window. */
  readonly envelope: ProtocolEnvelope;
}

export interface InboxDeletionJob {
  readonly cid: string;
  readonly tombstoneCid: string;
  readonly dueAtMs: number;
}

/** Metadata only: quarantined content is never stored by the relay. */
export interface InboxQuarantineRow {
  readonly cid: string;
  readonly author: string;
  readonly type: string;
  readonly reason: 'signer_role_invalid' | 'signer_key_revoked' | 'chain_fork';
  readonly relayId: string;
  readonly receivedAtMs: number;
}

/** A peer's `relay_removal` advisory, waiting for this relay's own operator. It changes no content here. */
export interface InboxRemovalAdvisory {
  readonly cid: string;
  readonly relayId: string;
  readonly target: string;
  readonly reasonCode: string;
  readonly statementOfReasons?: string;
  readonly receivedAtMs: number;
}

export interface RelayInboxTx {
  getRecord(cid: string): Promise<InboxRecord | undefined>;
  findRecordsByKey(author: string, recordKey: string): Promise<readonly InboxRecord[]>;
  /** Records of one chain at any of these seqs, whatever their status. */
  findChainRecords(key: ChainKey, seqs: readonly number[]): Promise<readonly InboxRecord[]>;
  /** Insert or replace by cid. */
  putRecord(record: InboxRecord): Promise<void>;
  /** Forgets a record that was never accepted (evicted, forked or blocked while buffered), so it can be resent. */
  removeRecord(cid: string): Promise<void>;
  getChain(key: ChainKey): Promise<InboxChainState | undefined>;
  putChain(key: ChainKey, state: InboxChainState): Promise<void>;
  authorStats(author: string): Promise<{ readonly anchoredAtMs?: number; readonly acceptedCount: number }>;
  /** The whole gap buffer of this relay tenant. Entries never carry the envelope (it lives on the record). */
  listBuffered(): Promise<readonly BufferedEnvelopeEntry[]>;
  putBuffered(entry: BufferedEnvelopeEntry): Promise<void>;
  removeBuffered(ids: readonly string[]): Promise<void>;
  putQuarantine(row: InboxQuarantineRow): Promise<void>;
  getTombstone(cid: string): Promise<InboxTombstone | undefined>;
  findTombstones(author: string): Promise<readonly InboxTombstone[]>;
  putTombstone(tombstone: InboxTombstone): Promise<void>;
  /** Unexpired `pendingTarget` tombstones: those of this author, and all of this relay tenant. */
  countPendingTombstones(author: string, nowMs: number): Promise<{ readonly issuer: number; readonly tenant: number }>;
  /** Drops `pendingTarget` tombstones targeting `targetCid` whose author is not `excludeAuthor`. */
  dropPendingTombstonesForTarget?(targetCid: string, excludeAuthor: string): Promise<number>;
  putDeletion(job: InboxDeletionJob): Promise<void>;
  listDeletions(): Promise<readonly InboxDeletionJob[]>;
  /** Removes the content and every derived copy for this cid, keeps the stub, and clears its deletion job. */
  purgeContent(cid: string): Promise<void>;
  /** Keeps one revocation per (author, revokedKey): the one that takes effect first. */
  putKeyRevocation(revocation: InboxKeyRevocation): Promise<void>;
  findKeyRevocation(author: string, revokedKey: string): Promise<InboxKeyRevocation | undefined>;
  /** Returns false when an advisory with this cid already exists. */
  putAdvisory(advisory: InboxRemovalAdvisory): Promise<boolean>;
  /** Drops tombstones past `retainUntilMs` and quarantine rows received before `quarantineBeforeMs`. */
  prune(nowMs: number, quarantineBeforeMs: number): Promise<{ readonly tombstones: number; readonly quarantine: number }>;
}

export interface InboxBatchLedgerEntry<T> {
  readonly bodyDigest: string;
  /** Null while the batch is in progress or ended with a retryable item. */
  readonly results: readonly T[] | null;
}

export interface RelayInboxStorePort<T = unknown> {
  /** All-or-nothing and serialized against other transactions: a throw leaves no trace. */
  transaction<R>(run: (tx: RelayInboxTx) => Promise<R>): Promise<R>;
  getBatch(relayId: string, batchId: string): Promise<InboxBatchLedgerEntry<T> | undefined>;
  putBatch(relayId: string, batchId: string, entry: InboxBatchLedgerEntry<T>, expiresAtMs: number): Promise<void>;
}

export interface RelayInboxDeps {
  /** Canonical URI of this relay's `POST /fed/v1/inbox`; a request signed for any other target is refused. */
  readonly inboxUri: string;
  readonly tenantScope: string;
  readonly store: RelayInboxStorePort<InboxItemOutcome>;
  readonly clock: InboxClock;
  readonly nonces: NonceStore;
  readonly peers: PeerRegistryPort;
  readonly quotas: PeerQuotaPort;
  readonly blocklist: InboxBlocklistPort;
  readonly authz: StatementAuthzPort;
  /** Optional per-statement inputs of the CAP-8 gate. Without them an `author` role requirement quarantines. */
  readonly authzOptions?: (envelope: DedupVerifiedEnvelope, peer: RelayPeer) => {
    readonly capability?: string;
    readonly ownerDid?: string;
    readonly context?: unknown;
  };
  /** Containment sentinel `federation_off`; true (or a throw) refuses every peer batch. */
  readonly federationKilled?: () => Promise<boolean> | boolean;
  /** Suspended authors may still delete their content and revoke their keys; everything else is refused. */
  readonly suspensions?: InboxSuspensionPort;
}

export interface InboxItemOutcome {
  /** Position in the request batch. */
  readonly index: number;
  /** Empty when the item could not be verified. */
  readonly cid: string;
  readonly status: 'accepted' | 'buffered' | 'duplicate' | 'advisory_recorded' | 'quarantined' | 'rejected';
  readonly code?: string;
  /**
   * `suspended` comes with code `FORBIDDEN` (CAP-5). The other two come with `FEDERATION_PAYLOAD_INVALID`: a location
   * cell finer than L2 (FED-1), or a public time that is not on the hour.
   */
  readonly reason?: 'suspended' | 'location_finer_than_l2' | 'time_not_on_hour';
  readonly retryable?: true;
  readonly chainGap?: true;
  /** Set for an applied author tombstone. `cids` are already hidden; `dueAtMs` is the purge deadline. */
  readonly deletion?: { readonly cids: readonly string[]; readonly dueAtMs: number; readonly pendingTarget: boolean };
}

export interface InboxBatchResult {
  readonly batchId: string;
  readonly relayId: string;
  /** True when these are the stored results of an earlier delivery and nothing was applied again. */
  readonly replayed: boolean;
  /** One outcome per envelope, in request order. */
  readonly results: readonly InboxItemOutcome[];
}
