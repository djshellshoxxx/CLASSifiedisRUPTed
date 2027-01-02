// One envelope of a peer batch: verify, block, age (FED-11), shape, role, CAP-8 gate, then store in one transaction.
import { appError, type AppError } from '@classrup/kernel';
import { entryFor, maxAgeOf, subjectKeyOf, validateInbound, portableError } from '../../protocol/portable/index.ts';
import type { ProtocolEnvelope } from '../../protocol/signatures/index.ts';
import { verifyChainEnvelope, type VerifiedChainEnvelope } from '../dedup/index.ts';
import { authorizeIngest } from '../ingest_gate/index.ts';
import { RELAY_TOMBSTONE_RETENTION_MS } from '../tombstone/index.ts';
import { chainKeyOf, dropBuffered, placeOnChain, type PlacementContext } from './chain.ts';
import { FEDERATION_INBOX_ERRORS, type FederationInboxErrorCode } from './errors.ts';
import type { InboxItemOutcome, InboxRecord, InboxTombstone, RelayInboxDeps, RelayInboxTx, RelayPeer } from './ports.ts';
import { KEY_REVOCATION_TYPES, SUSPENSION_EXEMPT_TYPES, parseKeyRevocation } from './revocation.ts';

const TOMBSTONE_TYPE = 'classrup.federation.tombstone/v1';
const REMOVAL_TYPE = 'classrup.federation.relay_removal/v1';
const MAX_CLOCK_SKEW_MS = 10 * 60_000;
const LISTING_TYPE = 'classrup.bazaar.listing/v1';
/** L2, the finest location a federated payload may carry, is a 5 character geohash (CTR-PRV-001). */
const L2_CELL_LENGTH = 5;
export const DELETION_DEADLINE_MS = 24 * 3_600_000;
/** mod_records V17: tombstones held while their target is unseen. Excess ones are refused, not stored. */
export const MAX_PENDING_TOMBSTONES_PER_ISSUER = 50;
export const MAX_PENDING_TOMBSTONES_PER_TENANT = 1_000;
/** Participant, relay-local and community statements never travel relay to relay (FED-1, FED-10). */
const PEER_AUDIENCES: ReadonlySet<string> = new Set(['public', 'as_target', 'relay_to_relay']);

type Reply = Omit<InboxItemOutcome, 'index'>;

const rejected = (cid: string, error: AppError): Reply => ({
  cid,
  status: 'rejected',
  code: error.code,
  ...(error.retryable ? { retryable: true as const } : {}),
});
const refuse = (cid: string, code: FederationInboxErrorCode): Reply => rejected(cid, FEDERATION_INBOX_ERRORS.make(code));
const unavailable = (cid: string): Reply => ({ cid, status: 'rejected', code: 'DEPENDENCY_UNAVAILABLE', retryable: true });

/** Same chain: by seq. Another device or stream has its own numbering, so fall back to the signed time. */
function atOrBefore(
  record: { readonly signerKey: string; readonly stream: string; readonly seq: number; readonly createdAtMs: number },
  tombstone: InboxTombstone,
): boolean {
  return record.signerKey === tombstone.signerKey && record.stream === tombstone.stream
    ? record.seq <= tombstone.seq
    : record.createdAtMs <= tombstone.createdAtMs;
}

/** Whether the field the shape check refused holds a location cell finer than L2. */
function finerThanL2(payload: unknown, field: unknown): boolean {
  if (typeof field !== 'string' || !/(cell|geohash)$/i.test(field)) return false;
  const value = field.split('.').reduce<unknown>((o, key) => (o as Record<string, unknown> | undefined)?.[key], payload);
  return typeof value === 'string' && value.length > L2_CELL_LENGTH;
}

/** max(180 days, target maxAge). With no target yet (`pending_target`) this is the 180 days alone. */
function retentionFor(types: readonly string[]): number {
  return Math.max(RELAY_TOMBSTONE_RETENTION_MS, ...types.map((t) => maxAgeOf(t) ?? 0));
}

export async function ingestItem(
  item: unknown,
  peer: RelayPeer,
  deps: RelayInboxDeps,
): Promise<Reply> {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    return rejected('', appError('VALIDATION_FAILED', { fields: [{ path: 'envelope', code: 'must_be_object' }] }));
  }
  // The batch was strict-parsed as a whole (no duplicate keys), so re-serializing one element keeps its JSON value.
  const verified = verifyChainEnvelope(JSON.stringify(item));
  if (!verified.ok) return rejected('', verified.error);
  const envelope: VerifiedChainEnvelope = verified.value;
  const { cid, type, author } = envelope;
  const declaredSigner = envelope.ext?.['signerKey'];
  const signerKey = typeof declaredSigner === 'string' ? declaredSigner : author;

  // Blocklists run before anything is persisted (FED-5); the reply never says which rule matched.
  if ((await deps.blocklist.isBlocked({ relayId: peer.relayId, author, signerKey, cid, type })) !== false) {
    return refuse(cid, 'FEDERATION_NOT_ACCEPTED');
  }

  const entry = entryFor(type, { followAlias: true });
  if (!entry) return rejected(cid, portableError('FEDERATION_SIGNER_ROLE_INVALID', { reason: 'unregistered_statement_type' }));
  if (!PEER_AUDIENCES.has(entry.audience) || entry.privacyClass !== 'P0') return refuse(cid, 'FEDERATION_NOT_ACCEPTED');

  const nowMs = deps.clock.now();
  const createdAtMs = Date.parse(envelope.createdAt);
  const maxAge = maxAgeOf(type);
  if (maxAge === undefined || createdAtMs > nowMs + MAX_CLOCK_SKEW_MS || (maxAge !== null && nowMs - createdAtMs > maxAge)) {
    return refuse(cid, 'FEDERATION_RECORD_TIME_INVALID');
  }

  const shaped = validateInbound(envelope);
  if (!shaped.ok) {
    const reason = finerThanL2(envelope.payload, shaped.error.params?.['field'])
      ? ('location_finer_than_l2' as const)
      : shaped.error.params?.['reason'] === 'fine_grained_timestamp'
        ? ('time_not_on_hour' as const)
        : undefined;
    return { ...rejected(cid, shaped.error), ...(reason ? { reason } : {}) };
  }
  const payload = envelope.payload as Record<string, unknown>;
  // FED-1: only the listing schema carries the owner's opt-in, and a peer must not send one without it.
  if (entry.type === LISTING_TYPE && payload['federationOptIn'] !== true) {
    return rejected(cid, portableError('FEDERATION_NOT_OPTED_IN', { type }));
  }

  if (entry.keyClass === 'relay') {
    // Relay-role statements count only when signed by the pinned key of the relay that delivered them.
    const pinned = peer.statementKeys.includes(signerKey);
    if (!pinned || (type === REMOVAL_TYPE && payload['relayId'] !== peer.relayId)) {
      return rejected(cid, portableError('FEDERATION_SIGNER_ROLE_INVALID', { reason: 'not_delivering_relay' }));
    }
  }

  const verdict = await authorizeIngest(envelope, {
    ...deps.authzOptions?.(envelope, peer),
    authz: deps.authz,
    tenantScope: deps.tenantScope,
  });
  if (verdict.kind === 'quarantine') {
    // A broken authorizer is not a verdict about the signer: ask the peer to retry instead of recording one.
    if (verdict.detail !== undefined) return unavailable(cid);
    await deps.store.transaction((tx) =>
      tx.putQuarantine({ cid, author, type, reason: verdict.statusReason, relayId: peer.relayId, receivedAtMs: nowMs }),
    );
    return { cid, status: 'quarantined', code: 'FEDERATION_SIGNER_ROLE_INVALID' };
  }

  const authorSuspended =
    deps.suspensions !== undefined && (await deps.suspensions.isSuspended(author, deps.tenantScope)) !== false;
  if (authorSuspended && !SUSPENSION_EXEMPT_TYPES.has(type)) {
    return { cid, status: 'rejected', code: 'FORBIDDEN', reason: 'suspended' };
  }

  if (type === REMOVAL_TYPE) {
    // FED-9: advisory only. Nothing is hidden or deleted here; this relay's own operator decides.
    const reasons = payload['statementOfReasons'];
    const inserted = await deps.store.transaction(async (tx) => {
      const ok = await tx.putAdvisory({
        cid,
        relayId: peer.relayId,
        target: String(payload['target']),
        reasonCode: String(payload['reasonCode']),
        ...(typeof reasons === 'string' ? { statementOfReasons: reasons } : {}),
        receivedAtMs: nowMs,
      });
      await tx.dropPendingTombstonesForTarget?.(cid, author);
      return ok;
    });
    return { cid, status: inserted ? 'advisory_recorded' : 'duplicate' };
  }

  const key = chainKeyOf(envelope);
  const recordKey = entry.statementClass === 'control' ? undefined : subjectKeyOf(type, envelope);
  const record: Omit<InboxRecord, 'status' | 'chainGap'> = {
    cid,
    type,
    author,
    signerKey,
    stream: key?.stream ?? '',
    seq: envelope.seq,
    prev: envelope.prev,
    createdAtMs,
    ...(recordKey !== undefined ? { recordKey } : {}),
    provenance: { receivedFromRelay: peer.relayId, via: [peer.relayId], receivedAtMs: nowMs },
    envelope: envelope as ProtocolEnvelope,
  };
  const context: PlacementContext = {
    source: peer.relayId,
    nowMs,
    tenantId: deps.tenantScope,
    authorSuspended,
    isBlocked: async (subject) => (await deps.blocklist.isBlocked(subject)) !== false,
  };

  if (type === TOMBSTONE_TYPE) return applyTombstone(envelope, record, context, deps);
  if (KEY_REVOCATION_TYPES.has(type)) return applyKeyRevocation(envelope, record, context, peer, deps);

  return deps.store.transaction(async (tx): Promise<Reply> => {
    const blocking = (await tx.findTombstones(author)).filter(
      (t) =>
        t.retainUntilMs > nowMs &&
        (t.target === cid ||
          (recordKey !== undefined && (t.target === recordKey || t.recordKey === recordKey) && atOrBefore(record, t))),
    );
    if (blocking.length > 0) {
      // The target arrived, so pending_target becomes applied: it leaves the V17 caps and is kept for the target's age.
      for (const { pendingTarget, ...applied } of blocking) {
        if (!pendingTarget) continue;
        await tx.putTombstone({ ...applied, retainUntilMs: Math.max(applied.retainUntilMs, nowMs + retentionFor([type])) });
      }
      await tx.dropPendingTombstonesForTarget?.(cid, author);
      return refuse(cid, 'FEDERATION_TOMBSTONED');
    }
    const existing = await tx.getRecord(cid);
    if (existing) {
      if (existing.status !== 'buffered') await tx.dropPendingTombstonesForTarget?.(cid, author);
      return { cid, status: 'duplicate' };
    }
    const placed = await placeOnChain(tx, envelope, record, context);
    if (!placed.ok) return rejected(cid, placed.error);
    switch (placed.value.kind) {
      case 'fork':
        await tx.putQuarantine({ cid, author, type, reason: 'chain_fork', relayId: peer.relayId, receivedAtMs: nowMs });
        return { cid, status: 'quarantined', code: 'FEDERATION_CHAIN_FORK' };
      case 'accepted':
        return { cid, status: 'accepted', ...(placed.value.chainGap ? { chainGap: true as const } : {}) };
      default:
        return { cid, status: placed.value.kind };
    }
  });
}

export interface HostedIngestDeps {
  readonly tenantScope: string;
  readonly store: RelayInboxDeps['store'];
  readonly clock: RelayInboxDeps['clock'];
  readonly blocklist: RelayInboxDeps['blocklist'];
  readonly authz: RelayInboxDeps['authz'];
  readonly authzOptions?: RelayInboxDeps['authzOptions'];
  readonly suspensions?: RelayInboxDeps['suspensions'];
}

export type HostedIngestOutcome = Reply & {
  readonly federateEligible: boolean;
  readonly envelope?: ProtocolEnvelope;
};

/**
 * Per-user signed statement submission (`POST /api/v1/submit`): binds `envelope.author` to `authenticatedDid`,
 * enforces strict verification, blocklist, age, shape, CAP-8 authz, suspension, tombstone/pending-tombstone
 * eviction, dedup, and chain placement. Never throws.
 */
export async function ingestHostedEnvelope(
  raw: string | unknown,
  authenticatedDid: string,
  deps: HostedIngestDeps,
): Promise<HostedIngestOutcome> {
  try {
    const serialized = typeof raw === 'string' ? raw : raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? JSON.stringify(raw) : null;
    if (serialized === null) {
      return { ...rejected('', appError('VALIDATION_FAILED', { fields: [{ path: 'envelope', code: 'must_be_object' }] })), federateEligible: false };
    }
    const verified = verifyChainEnvelope(serialized);
    if (!verified.ok) return { ...rejected('', verified.error), federateEligible: false };
    const envelope: VerifiedChainEnvelope = verified.value;
    const { cid, type, author } = envelope;
    const declaredSigner = envelope.ext?.['signerKey'];
    const signerKey = typeof declaredSigner === 'string' ? declaredSigner : author;

    if (author !== authenticatedDid || signerKey !== authenticatedDid) {
      return { cid, status: 'rejected', code: 'FEDERATION_AUTHOR_NOT_OWNED', federateEligible: false };
    }

    if ((await deps.blocklist.isBlocked({ relayId: 'local', author, signerKey, cid, type })) !== false) {
      return { ...refuse(cid, 'FEDERATION_NOT_ACCEPTED'), federateEligible: false };
    }

    const entry = entryFor(type, { followAlias: true });
    if (!entry) {
      return { ...rejected(cid, portableError('FEDERATION_SIGNER_ROLE_INVALID', { reason: 'unregistered_statement_type' })), federateEligible: false };
    }
    if (!PEER_AUDIENCES.has(entry.audience) || entry.privacyClass !== 'P0') {
      return { ...refuse(cid, 'FEDERATION_NOT_ACCEPTED'), federateEligible: false };
    }
    if (entry.keyClass === 'relay' || type === REMOVAL_TYPE) {
      return { ...rejected(cid, portableError('FEDERATION_SIGNER_ROLE_INVALID', { reason: 'relay_only_statement_type' })), federateEligible: false };
    }

    const nowMs = deps.clock.now();
    const createdAtMs = Date.parse(envelope.createdAt);
    const maxAge = maxAgeOf(type);
    if (maxAge === undefined || createdAtMs > nowMs + MAX_CLOCK_SKEW_MS || (maxAge !== null && nowMs - createdAtMs > maxAge)) {
      return { ...refuse(cid, 'FEDERATION_RECORD_TIME_INVALID'), federateEligible: false };
    }

    const shaped = validateInbound(envelope);
    if (!shaped.ok) {
      const reason = finerThanL2(envelope.payload, shaped.error.params?.['field'])
        ? ('location_finer_than_l2' as const)
        : shaped.error.params?.['reason'] === 'fine_grained_timestamp'
          ? ('time_not_on_hour' as const)
          : undefined;
      return { ...rejected(cid, shaped.error), ...(reason ? { reason } : {}), federateEligible: false };
    }

    const localPeer: RelayPeer = {
      relayId: 'local',
      requestPublicKey: new Uint8Array(32),
      statementKeys: [],
      quota: { windowMs: 60_000, maxBatches: 1, maxEnvelopes: 1 },
    };
    const verdict = await authorizeIngest(envelope, {
      ...deps.authzOptions?.(envelope, localPeer),
      authz: deps.authz,
      tenantScope: deps.tenantScope,
    });
    if (verdict.kind === 'quarantine') {
      if (verdict.detail !== undefined) return { ...unavailable(cid), federateEligible: false };
      await deps.store.transaction((tx) =>
        tx.putQuarantine({ cid, author, type, reason: verdict.statusReason, relayId: 'local', receivedAtMs: nowMs }),
      );
      return { cid, status: 'quarantined', code: 'FEDERATION_SIGNER_ROLE_INVALID', federateEligible: false };
    }

    const authorSuspended =
      deps.suspensions !== undefined && (await deps.suspensions.isSuspended(author, deps.tenantScope)) !== false;
    if (authorSuspended && !SUSPENSION_EXEMPT_TYPES.has(type)) {
      return { cid, status: 'rejected', code: 'FORBIDDEN', reason: 'suspended', federateEligible: false };
    }

    const key = chainKeyOf(envelope);
    const recordKey = entry.statementClass === 'control' ? undefined : subjectKeyOf(type, envelope);
    const record: Omit<InboxRecord, 'status' | 'chainGap'> = {
      cid,
      type,
      author,
      signerKey,
      stream: key?.stream ?? '',
      seq: envelope.seq,
      prev: envelope.prev,
      createdAtMs,
      ...(recordKey !== undefined ? { recordKey } : {}),
      provenance: { receivedFromRelay: 'local', via: [], receivedAtMs: nowMs },
      envelope: envelope as ProtocolEnvelope,
    };
    const context: PlacementContext = {
      source: 'local',
      nowMs,
      tenantId: deps.tenantScope,
      authorSuspended,
      isBlocked: async (subject) => (await deps.blocklist.isBlocked(subject)) !== false,
    };

    const payload = envelope.payload as Record<string, unknown>;
    const canFederate =
      type === TOMBSTONE_TYPE ||
      (entry.type === LISTING_TYPE
        ? payload['federationOptIn'] === true
        : entry.audience === 'public' && payload['federationOptIn'] !== false);

    if (type === TOMBSTONE_TYPE) {
      const reply = await applyTombstone(envelope, record, context, deps);
      return { ...reply, federateEligible: reply.status === 'accepted', envelope: envelope as ProtocolEnvelope };
    }
    if (KEY_REVOCATION_TYPES.has(type)) {
      const reply = await applyKeyRevocation(envelope, record, context, localPeer, deps);
      return { ...reply, federateEligible: reply.status === 'accepted' && canFederate, envelope: envelope as ProtocolEnvelope };
    }

    const reply = await deps.store.transaction(async (tx): Promise<Reply> => {
      const blocking = (await tx.findTombstones(author)).filter(
        (t) =>
          t.retainUntilMs > nowMs &&
          (t.target === cid ||
            (recordKey !== undefined && (t.target === recordKey || t.recordKey === recordKey) && atOrBefore(record, t))),
      );
      if (blocking.length > 0) {
        for (const { pendingTarget, ...applied } of blocking) {
          if (!pendingTarget) continue;
          await tx.putTombstone({ ...applied, retainUntilMs: Math.max(applied.retainUntilMs, nowMs + retentionFor([type])) });
        }
        await tx.dropPendingTombstonesForTarget?.(cid, author);
        return refuse(cid, 'FEDERATION_TOMBSTONED');
      }
      const existing = await tx.getRecord(cid);
      if (existing) {
        if (existing.status !== 'buffered') await tx.dropPendingTombstonesForTarget?.(cid, author);
        return { cid, status: 'duplicate' };
      }
      const placed = await placeOnChain(tx, envelope, record, context);
      if (!placed.ok) return rejected(cid, placed.error);
      switch (placed.value.kind) {
        case 'fork':
          await tx.putQuarantine({ cid, author, type, reason: 'chain_fork', relayId: 'local', receivedAtMs: nowMs });
          return { cid, status: 'quarantined', code: 'FEDERATION_CHAIN_FORK' };
        case 'accepted':
          return { cid, status: 'accepted', ...(placed.value.chainGap ? { chainGap: true as const } : {}) };
        default:
          return { cid, status: placed.value.kind };
      }
    });
    return {
      ...reply,
      federateEligible: reply.status === 'accepted' && canFederate,
      ...(reply.status === 'accepted' ? { envelope: envelope as ProtocolEnvelope } : {}),
    };
  } catch {
    return { ...unavailable(''), federateEligible: false };
  }
}

/** FED-4/FED-9: only the target's own author binds. The deletion applies at once, wherever the chain stands. */
async function applyTombstone(
  envelope: VerifiedChainEnvelope,
  record: Omit<InboxRecord, 'status' | 'chainGap'>,
  context: PlacementContext,
  deps: Pick<RelayInboxDeps, 'store'>,
): Promise<Reply> {
  const { cid, author } = record;
  const { nowMs } = context;
  const payload = envelope.payload as Record<string, unknown>;
  const target = String(payload['target'] ?? payload['targetCid'] ?? payload['targetRecordKey']);

  const reply = await deps.store.transaction(async (tx): Promise<Reply> => {
    if (await tx.getTombstone(cid)) return { cid, status: 'duplicate' };
    const direct = await tx.getRecord(target);
    if (direct && direct.author !== author) return refuse(cid, 'FEDERATION_TOMBSTONE_UNAUTHORIZED');

    const recordKey = direct ? direct.recordKey : target;
    const tombstone: InboxTombstone = {
      cid,
      author,
      signerKey: record.signerKey,
      stream: record.stream,
      seq: record.seq,
      createdAtMs: record.createdAtMs,
      target,
      ...(recordKey !== undefined ? { recordKey } : {}),
      reason: String(payload['reason']),
      receivedAtMs: nowMs,
      retainUntilMs: nowMs,
      envelope: envelope as ProtocolEnvelope,
    };
    // Held revisions of the same record at or before the tombstone go with it; a later republish stays.
    const older = recordKey === undefined ? [] : await tx.findRecordsByKey(author, recordKey);
    const held = [...(direct ? [direct] : []), ...older.filter((r) => r.cid !== direct?.cid && atOrBefore(r, tombstone))];
    const pendingTarget = held.length === 0;
    if (pendingTarget) {
      const pending = await tx.countPendingTombstones(author, nowMs);
      if (pending.issuer >= MAX_PENDING_TOMBSTONES_PER_ISSUER || pending.tenant >= MAX_PENDING_TOMBSTONES_PER_TENANT) {
        return rejected(cid, appError('RATE_LIMITED'));
      }
    }
    await tx.putTombstone({
      ...tombstone,
      retainUntilMs: nowMs + retentionFor(held.map((r) => r.type)),
      ...(pendingTarget ? { pendingTarget } : {}),
    });

    const dueAtMs = nowMs + DELETION_DEADLINE_MS;
    const cids: string[] = [];
    for (const r of held) {
      if (r.status === 'tombstoned') continue;
      await tx.putRecord({ ...r, status: 'tombstoned' });
      await tx.putDeletion({ cid: r.cid, tombstoneCid: cid, dueAtMs });
      cids.push(r.cid);
    }
    await recordTombstoneOnChain(tx, envelope, record, context);
    await tx.dropPendingTombstonesForTarget?.(cid, author);
    return { cid, status: 'accepted', deletion: { cids, dueAtMs, pendingTarget } };
  });

  // Purge now; anything that fails stays queued with its deadline for runRelayInboxMaintenance.
  for (const doomed of reply.deletion?.cids ?? []) {
    try {
      await deps.store.transaction((tx) => tx.purgeContent(doomed));
    } catch {
      continue;
    }
  }
  return reply;
}

/** A revocation applies at once, wherever the chain stands, in the same transaction that records the statement. */
async function applyKeyRevocation(
  envelope: VerifiedChainEnvelope,
  record: Omit<InboxRecord, 'status' | 'chainGap'>,
  context: PlacementContext,
  peer: RelayPeer,
  deps: Pick<RelayInboxDeps, 'store'>,
): Promise<Reply> {
  const { cid } = record;
  const parsed = parseKeyRevocation(envelope, record.signerKey, peer, context.nowMs);
  if (!parsed.ok) return rejected(cid, parsed.error);
  const revocation = parsed.value;
  return deps.store.transaction(async (tx): Promise<Reply> => {
    if (await tx.getRecord(cid)) return { cid, status: 'duplicate' };
    await tx.putKeyRevocation(revocation);
    // Statements still waiting that arrived after the key stopped being valid are forgotten.
    for (const waiting of await tx.listBuffered()) {
      if (
        waiting.author === revocation.author &&
        waiting.signerKey === revocation.revokedKey &&
        waiting.receivedAtMs >= revocation.effectiveFromMs &&
        !revocation.finalCids.includes(waiting.cid)
      ) {
        await dropBuffered(tx, waiting.cid);
      }
    }
    if (chainKeyOf(envelope)) await placeOnChain(tx, envelope, record, context);
    await tx.dropPendingTombstonesForTarget?.(cid, record.author);
    return { cid, status: 'accepted' };
  });
}

/** Keeps the author's chain contiguous. A full buffer or missing chain metadata never undoes the deletion. */
async function recordTombstoneOnChain(
  tx: RelayInboxTx,
  envelope: VerifiedChainEnvelope,
  record: Omit<InboxRecord, 'status' | 'chainGap'>,
  context: PlacementContext,
): Promise<void> {
  if (chainKeyOf(envelope)) await placeOnChain(tx, envelope, record, context);
}
