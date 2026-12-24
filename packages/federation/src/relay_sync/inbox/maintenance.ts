// Time-driven half of the inbox, for a relay scheduler: release expired gaps (FED-3/FED-8), finish deletions that
// failed at receipt (FED-4, 24 h), and drop tombstone stubs and quarantine rows past retention.
import { expired, planMissingRanges, type ChainKey, type ExpiredChainFetch } from '../dedup/index.ts';
import { drainChain, dropBuffered, quarantineBuffered, refuseBuffered } from './chain.ts';
import type { RelayInboxDeps } from './ports.ts';

const QUARANTINE_TTL_MS = 30 * 86_400_000;

export interface RelayInboxMaintenanceResult {
  readonly released: readonly string[];
  /** Predecessors still missing for released chains; the caller fetches them from peers. */
  readonly fetch: readonly ExpiredChainFetch[];
  readonly purged: number;
  readonly purgeFailed: number;
  /** Failed purges that are already past their 24 h deadline: alert on any value above zero. */
  readonly purgeOverdue: number;
  readonly prunedTombstones: number;
  readonly prunedQuarantine: number;
}

export async function runRelayInboxMaintenance(
  deps: Pick<RelayInboxDeps, 'store' | 'clock' | 'blocklist' | 'suspensions' | 'tenantScope'>,
): Promise<RelayInboxMaintenanceResult> {
  const nowMs = deps.clock.now();

  // Read before the release transaction: a host may serve this port from the same database connection.
  const suspended = new Set<string>();
  if (deps.suspensions) {
    const waiting = await deps.store.transaction((tx) => tx.listBuffered());
    for (const author of new Set(waiting.map((e) => e.author))) {
      if ((await deps.suspensions.isSuspended(author, deps.tenantScope)) !== false) suspended.add(author);
    }
  }

  const gaps = await deps.store.transaction(async (tx) => {
    const due = expired(await tx.listBuffered(), nowMs);
    if (!due.ok) throw new Error(due.error.code);
    const released: string[] = [];
    const chains = new Map<string, { key: ChainKey; headSeq: number; seqs: number[] }>();
    for (const { entry } of due.value.released) {
      await tx.removeBuffered([entry.id]);
      const record = await tx.getRecord(entry.cid);
      if (!record) continue;
      const key: ChainKey = { author: entry.author, signerKey: entry.signerKey, stream: entry.stream };
      const state = await tx.getChain(key);
      const id = JSON.stringify([key.author, key.signerKey, key.stream]);
      const chain = chains.get(id) ?? { key, headSeq: state?.head?.seq ?? 0, seqs: [] };
      chains.set(id, chain);
      chain.seqs.push(entry.seq);
      // The blocklist may have changed while the statement waited.
      const subject = { relayId: record.provenance.receivedFromRelay, author: record.author, signerKey: record.signerKey, cid: record.cid, type: record.type };
      if ((await deps.blocklist.isBlocked(subject)) !== false) {
        await dropBuffered(tx, entry.cid);
        continue;
      }
      // So may the author's suspension or the signer's revocation (CAP-5, CAP-8).
      if (await refuseBuffered(tx, entry.cid, suspended.has(entry.author), nowMs)) continue;
      // Two statements that waited at the same seq are a fork (FED-8): the first released one stays.
      const rivals = await tx.findChainRecords(key, [entry.seq]);
      if (record.status === 'buffered' && rivals.some((r) => r.cid !== record.cid && r.status !== 'buffered')) {
        await quarantineBuffered(tx, record.cid, nowMs);
        await tx.putChain(key, {
          head: state?.head ?? null,
          forkCids: [...(state?.forkCids ?? []), record.cid, ...rivals.map((r) => r.cid).filter((c) => c !== record.cid)],
          conflictSeqs: [...(state?.conflictSeqs ?? []), entry.seq],
        });
        continue;
      }
      if (record.status === 'buffered') {
        await tx.putRecord({ ...record, status: 'accepted', chainGap: true });
        released.push(record.cid);
      }
      if (entry.seq > (state?.head?.seq ?? 0)) await drainChain(tx, key, { seq: entry.seq, cid: entry.cid }, nowMs, suspended.has(entry.author));
    }
    const fetch = [...chains.values()].map((c) => ({ chain: c.key, headSeq: c.headSeq, missing: planMissingRanges(c.headSeq, c.seqs) }));
    return { released, fetch };
  });

  let purged = 0;
  let purgeFailed = 0;
  let purgeOverdue = 0;
  for (const job of await deps.store.transaction((tx) => tx.listDeletions())) {
    try {
      await deps.store.transaction((tx) => tx.purgeContent(job.cid));
      purged += 1;
    } catch {
      purgeFailed += 1;
      if (job.dueAtMs <= nowMs) purgeOverdue += 1;
    }
  }

  const pruned = await deps.store.transaction((tx) => tx.prune(nowMs, nowMs - QUARANTINE_TTL_MS));
  return {
    ...gaps,
    purged,
    purgeFailed,
    purgeOverdue,
    prunedTombstones: pruned.tombstones,
    prunedQuarantine: pruned.quarantine,
  };
}
