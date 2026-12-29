// CTR-PRV-001 PRV-6 (relay side): relays honour signed tombstones. Pure ingest logic over injected ports and clock.
//  - signature verified with the strict Ed25519 envelope verifier (never raw crypto.subtle.verify);
//  - only the original listing author may tombstone it; unknown targets are held as `pending_target` and bind only
//    to statements by the same author, so a stranger cannot pre-block someone else's listing;
//  - idempotent by tombstone cid; retention is fixed at first receipt (180 days) and never extended by replays;
//  - a later copy of a tombstoned listing (same cid, or same author and listing at or before the tombstone's chain
//    position) is refused until retention lapses; an author's own later chain position stays allowed.
import { uuidv7, z } from '@classrup/kernel';
import { retention } from '@classrup/privacy';
import { verifyEnvelope, type Envelope, type VerifiedEnvelope } from '../../envelope.ts';

export const RELAY_TOMBSTONE_TYPE = 'classrup.alpha.tombstone/v1';
export const RELAY_TOMBSTONE_RETENTION_MS = retention.TOMBSTONE_RETENTION_DAYS * 86_400_000;
const DEFAULT_PRUNE_LIMIT = 500;

// Mirrors the signed alpha payload emitted by bazaar and parsed by discovery (federation sits beside both, so the
// shape is restated here instead of importing a same-layer package).
const tombstonePayloadSchema = z.strictObject({
  listingId: uuidv7(),
  ownerId: z.string().startsWith('did:key:').max(128),
  revision: z.int().min(1),
  target: z.string().min(1).max(200),
  reason: z.enum(['owner', 'policy_changed', 'closed', 'archived', 'account_deleted']),
});

export interface RelayTombstoneRecord {
  readonly tombstoneCid: string;
  readonly targetCid: string;
  readonly listingId: string;
  readonly author: string;
  readonly seq: number;
  readonly reason: string;
  readonly status: 'applied' | 'pending_target';
  readonly receivedAtMs: number;
  readonly retainUntilMs: number;
  /** Signed evidence, kept so the relay can re-serve the tombstone for the whole retention window. */
  readonly envelope: VerifiedEnvelope;
}

export interface RelayTombstoneStorePort {
  /** Atomic: stores the record only if no record has this tombstone cid; returns the stored record either way. */
  insertIfAbsent(record: RelayTombstoneRecord): Promise<{ readonly inserted: boolean; readonly record: RelayTombstoneRecord }>;
  /** Records whose target cid equals `targetCid` or whose listing id equals `listingId` (either may be omitted). */
  find(query: {
    readonly targetCid?: string;
    readonly listingId?: string;
  }): Promise<readonly RelayTombstoneRecord[]>;
  /** Records with `retainUntilMs <= atMs`, at most `limit`. */
  listExpired(atMs: number, limit: number): Promise<readonly RelayTombstoneRecord[]>;
  delete(tombstoneCid: string): Promise<void>;
}

export interface RelayTombstoneTarget {
  readonly cid: string;
  readonly author: string;
  readonly listingId: string;
}

export interface RelayContentPort {
  /** Held listing statements whose cid equals `targetCid` or whose listing id equals `listingId`. */
  findTargets(query: { readonly targetCid: string; readonly listingId: string }): Promise<readonly RelayTombstoneTarget[]>;
  /** Idempotent: removes the content and public view for these cids. */
  purge(cids: readonly string[]): Promise<void>;
}

export interface RelayTombstoneClock {
  now(): number;
}

export interface RelayTombstoneIngestDeps {
  readonly store: RelayTombstoneStorePort;
  readonly content: RelayContentPort;
  readonly clock: RelayTombstoneClock;
}

export type RelayTombstoneRefusal =
  | 'invalid_envelope'
  | 'invalid_signature'
  | 'wrong_type'
  | 'invalid_payload'
  | 'owner_mismatch'
  | 'target_author_mismatch'
  | 'target_listing_mismatch'
  | 'store_error';

export type RelayTombstoneOutcome =
  | {
      readonly kind: 'applied' | 'pending_target' | 'duplicate';
      readonly tombstoneCid: string;
      readonly targetCid: string;
      readonly status: RelayTombstoneRecord['status'];
      readonly purged: boolean;
      readonly retainUntilMs: number;
    }
  | { readonly kind: 'refused'; readonly reason: RelayTombstoneRefusal; readonly retryable?: true };

function refused(reason: RelayTombstoneRefusal, retryable?: true): RelayTombstoneOutcome {
  return { kind: 'refused', reason, ...(retryable ? { retryable } : {}) };
}

/**
 * Ingests one signed tombstone. Never throws: every failure is a `refused` outcome, and port failures are retryable.
 * Nothing is written or purged unless the signature, owner binding and target authorship all check out.
 */
export async function ingestRelayTombstone(
  input: unknown,
  deps: RelayTombstoneIngestDeps,
): Promise<RelayTombstoneOutcome> {
  const nowMs = deps.clock.now();

  let envelope: VerifiedEnvelope;
  try {
    envelope = await verifyEnvelope(input, { expectedType: RELAY_TOMBSTONE_TYPE, now: nowMs });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === 'Wrong statement type') return refused('wrong_type');
    if (message === 'Invalid signature') return refused('invalid_signature');
    return refused('invalid_envelope');
  }

  const parsed = tombstonePayloadSchema.safeParse(envelope.payload);
  if (!parsed.success) return refused('invalid_payload');
  const payload = parsed.data;
  if (payload.ownerId !== envelope.author) return refused('owner_mismatch');

  let targets: readonly RelayTombstoneTarget[];
  try {
    targets = await deps.content.findTargets({ targetCid: payload.target, listingId: payload.listingId });
  } catch {
    return refused('store_error', true);
  }
  const direct = targets.find((t) => t.cid === payload.target);
  if (direct && direct.author !== envelope.author) return refused('target_author_mismatch');
  if (direct && direct.listingId !== payload.listingId) return refused('target_listing_mismatch');
  const owned = targets.filter((t) => t.author === envelope.author && t.listingId === payload.listingId);
  const status: RelayTombstoneRecord['status'] = direct || owned.length > 0 ? 'applied' : 'pending_target';

  // Record first, purge second: a purge failure must not leave the content free to be re-admitted.
  let stored: { readonly inserted: boolean; readonly record: RelayTombstoneRecord };
  try {
    stored = await deps.store.insertIfAbsent({
      tombstoneCid: envelope.cid,
      targetCid: payload.target,
      listingId: payload.listingId,
      author: envelope.author,
      seq: envelope.seq,
      reason: payload.reason,
      status,
      receivedAtMs: nowMs,
      retainUntilMs: nowMs + RELAY_TOMBSTONE_RETENTION_MS,
      envelope,
    });
  } catch {
    return refused('store_error', true);
  }

  let purged = false;
  if (owned.length > 0) {
    try {
      await deps.content.purge(owned.map((t) => t.cid));
      purged = true;
    } catch {
      purged = false;
    }
  }

  return {
    kind: stored.inserted ? status : 'duplicate',
    tombstoneCid: stored.record.tombstoneCid,
    targetCid: stored.record.targetCid,
    status: stored.record.status,
    purged,
    retainUntilMs: stored.record.retainUntilMs,
  };
}

export interface ListingStatementRef {
  readonly cid: string;
  readonly author: string;
  readonly seq: number;
  readonly listingId?: string;
}

/** Reads the chain position and (if present) the signed listing id from a verified listing statement. */
export function listingRefFromEnvelope(envelope: Pick<Envelope, 'cid' | 'author' | 'seq' | 'payload'>): ListingStatementRef {
  const payload = envelope.payload;
  const listingId =
    typeof payload === 'object' && payload !== null && typeof (payload as { listingId?: unknown }).listingId === 'string'
      ? (payload as { listingId: string }).listingId
      : undefined;
  return {
    cid: envelope.cid,
    author: envelope.author,
    seq: envelope.seq,
    ...(listingId !== undefined ? { listingId } : {}),
  };
}

export type RelayResurrectionVerdict =
  | { readonly kind: 'allow' }
  | {
      readonly kind: 'refuse';
      readonly reason: 'tombstoned';
      readonly tombstoneCid: string;
      readonly retainUntilMs: number;
    }
  | { readonly kind: 'refuse'; readonly reason: 'tombstone_check_failed' };

/**
 * Admission check for a listing statement arriving after (or before) its tombstone. Fails closed: if the tombstone
 * store cannot be read the statement is refused. Expired (past 180 days) tombstones no longer block.
 */
export async function checkRelayResurrection(
  statement: ListingStatementRef,
  deps: Pick<RelayTombstoneIngestDeps, 'store' | 'clock'>,
): Promise<RelayResurrectionVerdict> {
  let records: readonly RelayTombstoneRecord[];
  try {
    const nowMs = deps.clock.now();
    records = (
      await deps.store.find({
        targetCid: statement.cid,
        ...(statement.listingId !== undefined ? { listingId: statement.listingId } : {}),
      })
    ).filter((r) => r.retainUntilMs > nowMs);
  } catch {
    return { kind: 'refuse', reason: 'tombstone_check_failed' };
  }
  for (const record of records) {
    if (record.author !== statement.author) {
      if (record.status === 'pending_target' && record.targetCid === statement.cid) {
        await deps.store.delete(record.tombstoneCid).catch(() => undefined);
      }
      continue;
    }
    const sameCid = record.targetCid === statement.cid;
    const olderCopy = statement.listingId !== undefined && record.listingId === statement.listingId && statement.seq <= record.seq;
    if (sameCid || olderCopy) {
      return { kind: 'refuse', reason: 'tombstoned', tombstoneCid: record.tombstoneCid, retainUntilMs: record.retainUntilMs };
    }
  }
  return { kind: 'allow' };
}

export interface PruneResult {
  readonly pruned: number;
  readonly failed: number;
  readonly listFailed?: true;
}

/** Deletes tombstones past their retention time, at most `limit` per call. Never throws. */
export async function pruneExpiredTombstones(
  deps: Pick<RelayTombstoneIngestDeps, 'store' | 'clock'>,
  options: { readonly limit?: number } = {},
): Promise<PruneResult> {
  let expired: readonly RelayTombstoneRecord[];
  try {
    expired = await deps.store.listExpired(deps.clock.now(), options.limit ?? DEFAULT_PRUNE_LIMIT);
  } catch {
    return { pruned: 0, failed: 0, listFailed: true };
  }
  let pruned = 0;
  let failed = 0;
  for (const record of expired) {
    try {
      await deps.store.delete(record.tombstoneCid);
      pruned += 1;
    } catch {
      failed += 1;
    }
  }
  return { pruned, failed };
}
