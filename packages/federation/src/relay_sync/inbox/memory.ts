// In-memory adapters of the inbox ports, for tests and single-process hosts. Nothing survives a restart.
import type { BufferedEnvelopeEntry, ChainKey } from '../dedup/index.ts';
import type {
  InboxBatchLedgerEntry,
  InboxBlocklistPort,
  InboxChainState,
  InboxDeletionJob,
  InboxItemOutcome,
  InboxKeyRevocation,
  InboxQuarantineRow,
  InboxRecord,
  InboxRemovalAdvisory,
  InboxTombstone,
  PeerQuotaPort,
  PeerRegistryPort,
  RelayInboxStorePort,
  RelayInboxTx,
  RelayPeer,
} from './ports.ts';

export interface InMemoryInboxStore extends RelayInboxStorePort<InboxItemOutcome> {
  /** Read-only views for hosts and tests. */
  readonly records: ReadonlyMap<string, InboxRecord>;
  readonly tombstones: ReadonlyMap<string, InboxTombstone>;
  readonly quarantine: ReadonlyMap<string, InboxQuarantineRow>;
  readonly advisories: ReadonlyMap<string, InboxRemovalAdvisory>;
  readonly deletions: ReadonlyMap<string, InboxDeletionJob>;
  readonly revocations: ReadonlyMap<string, InboxKeyRevocation>;
}

const chainId = (key: ChainKey): string => JSON.stringify([key.author, key.signerKey, key.stream]);

export function createInMemoryInboxStore(): InMemoryInboxStore {
  const records = new Map<string, InboxRecord>();
  const chains = new Map<string, InboxChainState>();
  const buffered = new Map<string, BufferedEnvelopeEntry>();
  const tombstones = new Map<string, InboxTombstone>();
  const quarantine = new Map<string, InboxQuarantineRow>();
  const advisories = new Map<string, InboxRemovalAdvisory>();
  const deletions = new Map<string, InboxDeletionJob>();
  const revocations = new Map<string, InboxKeyRevocation>();
  const batches = new Map<string, { entry: InboxBatchLedgerEntry<InboxItemOutcome>; expiresAtMs: number }>();
  let tail: Promise<unknown> = Promise.resolve();

  function txFor(undo: (() => void)[]): RelayInboxTx {
    const remember = <V>(map: Map<string, V>, key: string): void => {
      const had = map.has(key);
      const before = map.get(key);
      undo.push(() => {
        if (had) map.set(key, before as V);
        else map.delete(key);
      });
    };
    const set = <V>(map: Map<string, V>, key: string, value: V): void => {
      remember(map, key);
      map.set(key, value);
    };
    const remove = <V>(map: Map<string, V>, key: string): boolean => {
      if (!map.has(key)) return false;
      remember(map, key);
      return map.delete(key);
    };
    return {
      getRecord: async (cid) => records.get(cid),
      findRecordsByKey: async (author, recordKey) =>
        [...records.values()].filter((r) => r.author === author && r.recordKey === recordKey),
      findChainRecords: async (key, seqs) =>
        [...records.values()].filter(
          (r) => r.author === key.author && r.signerKey === key.signerKey && r.stream === key.stream && seqs.includes(r.seq),
        ),
      putRecord: async (record) => set(records, record.cid, record),
      removeRecord: async (cid) => {
        remove(records, cid);
      },
      getChain: async (key) => chains.get(chainId(key)),
      putChain: async (key, state) => set(chains, chainId(key), state),
      authorStats: async (author) => {
        const accepted = [...records.values()].filter((r) => r.author === author && r.status !== 'buffered');
        return {
          acceptedCount: accepted.length,
          ...(accepted.length > 0 ? { anchoredAtMs: Math.min(...accepted.map((r) => r.provenance.receivedAtMs)) } : {}),
        };
      },
      listBuffered: async () => [...buffered.values()],
      putBuffered: async (entry) => set(buffered, entry.id, entry),
      removeBuffered: async (ids) => {
        for (const id of ids) remove(buffered, id);
      },
      putQuarantine: async (row) => set(quarantine, row.cid, row),
      getTombstone: async (cid) => tombstones.get(cid),
      findTombstones: async (author) => [...tombstones.values()].filter((t) => t.author === author),
      putTombstone: async (tombstone) => set(tombstones, tombstone.cid, tombstone),
      countPendingTombstones: async (author, nowMs) => {
        const pending = [...tombstones.values()].filter((t) => t.pendingTarget && t.retainUntilMs > nowMs);
        return { issuer: pending.filter((t) => t.author === author).length, tenant: pending.length };
      },
      dropPendingTombstonesForTarget: async (targetCid, excludeAuthor) => {
        let dropped = 0;
        for (const [cid, t] of tombstones) {
          if (t.pendingTarget && t.target === targetCid && t.author !== excludeAuthor && remove(tombstones, cid)) {
            dropped += 1;
          }
        }
        return dropped;
      },
      putDeletion: async (job) => set(deletions, job.cid, job),
      listDeletions: async () => [...deletions.values()],
      purgeContent: async (cid) => {
        const record = records.get(cid);
        if (record) {
          const { envelope: _purged, ...stub } = record;
          set(records, cid, stub);
        }
        remove(deletions, cid);
      },
      putKeyRevocation: async (revocation) => {
        const id = JSON.stringify([revocation.author, revocation.revokedKey]);
        const held = revocations.get(id);
        if (!held || revocation.effectiveFromMs < held.effectiveFromMs) set(revocations, id, revocation);
      },
      findKeyRevocation: async (author, revokedKey) => revocations.get(JSON.stringify([author, revokedKey])),
      putAdvisory: async (advisory) => {
        if (advisories.has(advisory.cid)) return false;
        set(advisories, advisory.cid, advisory);
        return true;
      },
      prune: async (nowMs, quarantineBeforeMs) => {
        let dropped = 0;
        let released = 0;
        for (const [cid, t] of tombstones) if (t.retainUntilMs <= nowMs && remove(tombstones, cid)) dropped += 1;
        for (const [cid, row] of quarantine) if (row.receivedAtMs < quarantineBeforeMs && remove(quarantine, cid)) released += 1;
        for (const [id, batch] of batches) if (batch.expiresAtMs <= nowMs) remove(batches, id);
        return { tombstones: dropped, quarantine: released };
      },
    };
  }

  return {
    records,
    tombstones,
    quarantine,
    advisories,
    deletions,
    revocations,
    transaction<R>(run: (tx: RelayInboxTx) => Promise<R>): Promise<R> {
      const result = tail.then(async () => {
        const undo: (() => void)[] = [];
        try {
          return await run(txFor(undo));
        } catch (error) {
          for (let i = undo.length - 1; i >= 0; i -= 1) undo[i]!();
          throw error;
        }
      });
      tail = result.catch(() => undefined);
      return result;
    },
    getBatch: async (relayId, batchId) => batches.get(JSON.stringify([relayId, batchId]))?.entry,
    putBatch: async (relayId, batchId, entry, expiresAtMs) => {
      batches.set(JSON.stringify([relayId, batchId]), { entry, expiresAtMs });
    },
  };
}

export function createInMemoryPeerRegistry(peers: Readonly<Record<string, RelayPeer>>): PeerRegistryPort {
  const byKeyId = new Map(Object.entries(peers));
  return { findByKeyId: (keyid) => byKeyId.get(keyid) ?? null };
}

/** Fixed window per peer. */
export function createInMemoryPeerQuotas(): PeerQuotaPort {
  const windows = new Map<string, { startMs: number; batches: number; envelopes: number }>();
  return {
    consume(relayId, envelopes, quota, nowMs) {
      let window = windows.get(relayId);
      if (!window || nowMs - window.startMs >= quota.windowMs) window = { startMs: nowMs, batches: 0, envelopes: 0 };
      if (window.batches + 1 > quota.maxBatches || window.envelopes + envelopes > quota.maxEnvelopes) return false;
      windows.set(relayId, { startMs: window.startMs, batches: window.batches + 1, envelopes: window.envelopes + envelopes });
      return true;
    },
  };
}

export function createInMemoryBlocklist(
  blocked: {
    readonly relayIds?: readonly string[];
    readonly dids?: readonly string[];
    readonly cids?: readonly string[];
  } = {},
): InboxBlocklistPort {
  const relayIds = new Set(blocked.relayIds);
  const dids = new Set(blocked.dids);
  const cids = new Set(blocked.cids);
  return {
    isBlocked: (subject) =>
      relayIds.has(subject.relayId) ||
      (subject.author !== undefined && dids.has(subject.author)) ||
      (subject.signerKey !== undefined && dids.has(subject.signerKey)) ||
      (subject.cid !== undefined && cids.has(subject.cid)),
  };
}
