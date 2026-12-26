// Chain placement (CTR-FED-001 FED-3, FED-8): applies the dedup decision to the store inside the caller's transaction.
// Decision semantics stay in ../dedup; this file only persists what `decide` and `drain` return.
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import {
  FRESH_AUTHOR_AGE_MS,
  FRESH_AUTHOR_MIN_ACCEPTED,
  GAP_BUFFER_WINDOW_MS,
  MAX_BUFFERED_PER_HISTORY_AUTHOR,
  MAX_BUFFERED_PER_FRESH_AUTHOR,
  MAX_BUFFERED_PER_SOURCE,
  MAX_BUFFERED_PER_TENANT,
  MAX_FRESH_SHARE_PER_TENANT,
  dedupErr,
  decide,
  drain,
  type ChainKey,
  type ChainHead,
  type ContinuityStub,
  type DedupVerifiedEnvelope,
} from '../dedup/index.ts';
import type { InboxBlockSubject, InboxChainState, InboxRecord, RelayInboxTx } from './ports.ts';
import { SUSPENSION_EXEMPT_TYPES } from './revocation.ts';

export type Placement =
  | { readonly kind: 'accepted'; readonly chainGap?: true }
  | { readonly kind: 'buffered' }
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'fork' };

export interface PlacementContext {
  readonly source: string;
  readonly nowMs: number;
  readonly tenantId: string;
  /** Whether this relay has suspended the chain's author, read before the transaction. */
  readonly authorSuspended: boolean;
  /** The blocklist in force now: a waiting statement is checked again before it is released. */
  readonly isBlocked: IsBlocked;
}

/** True when the blocklist refuses the subject. */
export type IsBlocked = (subject: InboxBlockSubject) => Promise<boolean>;

const EMPTY_CHAIN: InboxChainState = { head: null, forkCids: [], conflictSeqs: [] };

const sameChain = (a: ChainKey, b: ChainKey): boolean =>
  a.author === b.author && a.signerKey === b.signerKey && a.stream === b.stream;

export const unique = <T>(have: readonly T[], add: readonly T[]): T[] => [...new Set([...have, ...add])];

export function chainKeyOf(envelope: DedupVerifiedEnvelope): ChainKey | undefined {
  const signerKey = envelope.ext?.['signerKey'];
  const stream = envelope.ext?.['stream'];
  if (typeof signerKey !== 'string' || !signerKey || typeof stream !== 'string' || !stream) return undefined;
  return { author: envelope.author, signerKey, stream };
}

/** Removes a statement from the gap buffer for good. A tombstoned stub stays; a never-accepted record is forgotten. */
export async function dropBuffered(tx: RelayInboxTx, cid: string): Promise<void> {
  await tx.removeBuffered([cid]);
  if ((await tx.getRecord(cid))?.status === 'buffered') await tx.removeRecord(cid);
}

/** A buffered statement that turned out to be a fork: metadata goes to quarantine, content is not kept. */
export async function quarantineBuffered(tx: RelayInboxTx, cid: string, nowMs: number): Promise<void> {
  const record = await tx.getRecord(cid);
  if (record?.status === 'buffered') {
    const { author, type, provenance } = record;
    await tx.putQuarantine({ cid, author, type, reason: 'chain_fork', relayId: provenance.receivedFromRelay, receivedAtMs: nowMs });
  }
  await dropBuffered(tx, cid);
}

/**
 * CAP-5/CAP-8/FED-5: a waiting statement is judged again before it leaves the buffer, not only when it arrived.
 * True when it was refused and dropped; a revoked signer also leaves a quarantine row.
 */
export async function refuseBuffered(
  tx: RelayInboxTx,
  cid: string,
  authorSuspended: boolean,
  nowMs: number,
  isBlocked: IsBlocked,
): Promise<boolean> {
  const record = await tx.getRecord(cid);
  if (record?.status !== 'buffered') return false;
  const { author, signerKey, type, provenance } = record;
  if (await isBlocked({ relayId: provenance.receivedFromRelay, author, signerKey, cid, type })) {
    await dropBuffered(tx, cid);
    return true;
  }
  const revocation = await tx.findKeyRevocation(author, signerKey);
  const revoked =
    revocation !== undefined &&
    revocation.effectiveFromMs <= nowMs &&
    revocation.cid !== cid &&
    !revocation.finalCids.includes(cid);
  if (!revoked && !(authorSuspended && !SUSPENSION_EXEMPT_TYPES.has(type))) return false;
  if (revoked) {
    await tx.putQuarantine({ cid, author, type, reason: 'signer_key_revoked', relayId: provenance.receivedFromRelay, receivedAtMs: nowMs });
  }
  await dropBuffered(tx, cid);
  return true;
}

/** Persists an accepted record and drops any foreign pendingTarget tombstones targeting its cid. */
export async function acceptRecord(tx: RelayInboxTx, record: InboxRecord): Promise<void> {
  await tx.putRecord(record);
  await tx.dropPendingTombstonesForTarget?.(record.cid, record.author);
}

/** Accepts every buffered successor that now connects to `head`, then persists the chain state. */
export async function drainChain(
  tx: RelayInboxTx,
  key: ChainKey,
  head: ChainHead,
  nowMs: number,
  authorSuspended: boolean,
  isBlocked: IsBlocked,
): Promise<void> {
  const mine = [];
  for (const entry of (await tx.listBuffered()).filter((e) => sameChain(e, key) && !e.heldOnFork)) {
    if (!(await refuseBuffered(tx, entry.cid, authorSuspended, nowMs, isBlocked))) mine.push(entry);
  }
  const result = drain(mine, head);
  for (const entry of result.accepted) {
    const record = await tx.getRecord(entry.cid);
    // A record tombstoned while it waited stays tombstoned; its chain position still advances the head.
    if (record?.status === 'buffered') await acceptRecord(tx, { ...record, status: 'accepted' });
  }
  await tx.removeBuffered([...result.accepted, ...result.skippedDuplicates].map((e) => e.id));
  for (const notice of result.forks) await quarantineBuffered(tx, notice.cid, nowMs);
  const state = (await tx.getChain(key)) ?? EMPTY_CHAIN;
  await tx.putChain(key, {
    head: result.head,
    forkCids: unique(state.forkCids, result.forks.flatMap((f) => [f.cid, ...(f.existingCid ? [f.existingCid] : [])])),
    conflictSeqs: unique(state.conflictSeqs, result.forks.map((f) => f.seq)),
  });
}

/** Places one verified, authorized statement on its chain. `record.status` and `chainGap` are set here. */
export async function placeOnChain(
  tx: RelayInboxTx,
  envelope: DedupVerifiedEnvelope,
  record: Omit<InboxRecord, 'status' | 'chainGap'>,
  context: PlacementContext,
): Promise<Result<Placement, AppError>> {
  const key: ChainKey = { author: record.author, signerKey: record.signerKey, stream: record.stream };
  const state = (await tx.getChain(key)) ?? EMPTY_CHAIN;
  const stats = await tx.authorStats(record.author);
  const buffered = await tx.listBuffered();
  const neighbours = new Map<number, ContinuityStub>();
  for (const r of await tx.findChainRecords(key, [record.seq - 1, record.seq, record.seq + 1])) {
    if (r.status !== 'buffered') neighbours.set(r.seq, { cid: r.cid, seq: r.seq, prev: r.prev });
  }

  const decided = decide(
    envelope,
    {
      head: state.head,
      knownCids: (await tx.getRecord(record.cid)) ? [record.cid] : [],
      neighbours,
      ...(state.forkCids.length > 0 ? { openForks: { cids: state.forkCids, conflictSeqs: state.conflictSeqs } } : {}),
      ...(stats.anchoredAtMs !== undefined ? { authorAnchoredAtMs: stats.anchoredAtMs } : {}),
      authorAcceptedCount: stats.acceptedCount,
      bufferedEntries: buffered,
    },
    context,
  );
  if (!decided.ok) return decided;
  const decision = decided.value;

  // Same definition as `decide`, so the tenant-wide fresh-author share cap counts correctly.
  const isFreshAuthor =
    stats.anchoredAtMs === undefined ||
    (context.nowMs - stats.anchoredAtMs < FRESH_AUTHOR_AGE_MS && stats.acceptedCount < FRESH_AUTHOR_MIN_ACCEPTED);

  const buffer = async (heldOnFork: boolean): Promise<void> => {
    await tx.putRecord({ ...record, status: 'buffered' });
    await tx.putBuffered({
      id: record.cid,
      cid: record.cid,
      author: record.author,
      signerKey: record.signerKey,
      stream: record.stream,
      seq: record.seq,
      prev: record.prev,
      source: context.source,
      isFreshAuthor,
      receivedAtMs: context.nowMs,
      bufferedUntilMs: context.nowMs + GAP_BUFFER_WINDOW_MS,
      ...(heldOnFork ? { heldOnFork: true } : {}),
    });
  };

  switch (decision.kind) {
    case 'duplicate':
      return ok({ kind: 'duplicate' });
    case 'anchor':
    case 'next':
    case 'reanchor': {
      const chainGap = decision.kind === 'reanchor' ? ({ chainGap: true } as const) : {};
      await acceptRecord(tx, { ...record, status: 'accepted', ...chainGap });
      await drainChain(tx, key, { seq: record.seq, cid: record.cid }, context.nowMs, context.authorSuspended, context.isBlocked);
      return ok({ kind: 'accepted', ...chainGap });
    }
    case 'backfill':
      await acceptRecord(tx, { ...record, status: 'accepted' });
      return ok({ kind: 'accepted' });
    case 'buffer':
      for (const id of decision.evictIds) await dropBuffered(tx, id);
      await buffer(false);
      return ok({ kind: 'buffered' });
    case 'held_on_fork': {
      // `decide` applies no cap on this path, so the same buffer limits are applied here: an equivocating author
      // or peer must not grow the buffer without bound. Held rows never expire, so nothing is evicted for them.
      const authorCap = isFreshAuthor ? MAX_BUFFERED_PER_FRESH_AUTHOR : MAX_BUFFERED_PER_HISTORY_AUTHOR;
      const caps = [
        ['author_cap', authorCap, buffered.filter((e) => e.author === record.author).length],
        ['source_cap', MAX_BUFFERED_PER_SOURCE, buffered.filter((e) => e.source === context.source).length],
        ['tenant_cap', MAX_BUFFERED_PER_TENANT, buffered.length],
        ['fresh_share_cap', MAX_FRESH_SHARE_PER_TENANT, isFreshAuthor ? buffered.filter((e) => e.isFreshAuthor).length : 0],
      ] as const;
      for (const [reason, cap, held] of caps) {
        if (held >= cap) return dedupErr('FEDERATION_BUFFER_FULL', { reason, cap });
      }
      await buffer(true);
      return ok({ kind: 'buffered' });
    }
    case 'fork':
      // A redelivered fork adds nothing: the chain row must not grow with every copy.
      if (!state.forkCids.includes(decision.incomingCid)) {
        await tx.putChain(key, {
          head: state.head,
          forkCids: unique(state.forkCids, [decision.existingCid, decision.incomingCid]),
          conflictSeqs: unique(state.conflictSeqs, [decision.conflictSeq]),
        });
      }
      return ok({ kind: 'fork' });
    default:
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'envelope', code: 'unknown_decision' }] }));
  }
}
