// F11.S02.M01 Outbound Delivery & Sync (PS-088): all 7 commands/queries + pause/resume/expiry helpers.
import {
  appError,
  defineCommand,
  defineQuery,
  err,
  ok,
  toIso,
  z,
  type AppError,
  type CommandContext,
  type QueryContext,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  didKeyDecode,
  federationSignatureErrors,
  verifyProtocolEnvelope,
  type ProtocolEnvelope,
  type RequestProfile,
} from '../../protocol/signatures/index.ts';
import { maxAgeOf } from '../../protocol/portable/index.ts';
import {
  federatedRecordRepo,
  tombstoneRepo,
  type RelayReceipt,
} from '../../protocol/records/index.ts';
import { peerRepo, trustErr } from '../../interop/trust/index.ts';
import { blockRuleRepo, evaluateBlockRules } from '../../interop/blocklists/index.ts';
import {
  DELIVERY_BACKOFF_BASE_MS,
  DELIVERY_BACKOFF_CAP_MS,
  DELIVERY_MAX_ATTEMPTS_PER_ROUND,
  DELIVERY_MAX_BATCH_BYTES,
  DELIVERY_MAX_BATCH_ENVELOPES,
  DELIVERY_MAX_ROUNDS,
  DELIVERY_ROUND_DELAYS_MS,
  computeDeliveryBackoff,
  evaluateCircuit,
  initialCircuitState,
  prepareSignedBatch,
  recordCircuitFailure,
  recordCircuitSuccess,
  splitIntoBoundedBatches,
  type CircuitBreakerConfig,
  type CircuitBreakerState,
  type CircuitStatus,
  type DeliveryBackoffDecision,
  type PrepareSignedBatchInput,
  type PreparedSignedBatch,
} from './backoff.ts';
import {
  FEDERATION_DELIVERY_ERRORS,
  deliveryErr,
  deliveryError,
  type FederationDeliveryErrorCode,
} from './errors.ts';
import {
  DELIVERY_FAILURE_REASONS,
  DELIVERY_INDEX_MIN_RETENTION_MS,
  DELIVERY_MODULE,
  OUTBOX_DEST_KINDS,
  OUTBOX_ENTRY_TTL_MS,
  OUTBOX_KINDS,
  OUTBOX_MAX_ACTIVE_PER_HOSTED_VAULT,
  OUTBOX_MAX_ACTIVE_PER_PEER,
  OUTBOX_PAUSED_REASONS,
  OUTBOX_STATES,
  canonicalDestinationId,
  circuitBreakerRepo,
  circuitStateRecordSchema,
  collectAllOutboxEntries,
  deliveryFailedEvent,
  deliveryIndexRecordSchema,
  deliveryIndexRepo,
  outboxDestinationSchema,
  peerOutboxMachine,
  peerOutboxRecordSchema,
  peerOutboxRepo,
  type CircuitStateRecord,
  type DeliveryFailureReason,
  type DeliveryIndexRecord,
  type OutboxDestination,
  type OutboxDestinationKind,
  type OutboxEntryKind,
  type OutboxPausedReason,
  type OutboxState,
  type PeerOutboxRecord,
} from './model.ts';

export {
  FEDERATION_DELIVERY_ERRORS,
  deliveryErr,
  deliveryError,
  type FederationDeliveryErrorCode,
  DELIVERY_BACKOFF_BASE_MS,
  DELIVERY_BACKOFF_CAP_MS,
  DELIVERY_MAX_ATTEMPTS_PER_ROUND,
  DELIVERY_MAX_BATCH_BYTES,
  DELIVERY_MAX_BATCH_ENVELOPES,
  DELIVERY_MAX_ROUNDS,
  DELIVERY_ROUND_DELAYS_MS,
  computeDeliveryBackoff,
  evaluateCircuit,
  initialCircuitState,
  prepareSignedBatch,
  recordCircuitFailure,
  recordCircuitSuccess,
  splitIntoBoundedBatches,
  type CircuitBreakerConfig,
  type CircuitBreakerState,
  type CircuitStatus,
  type DeliveryBackoffDecision,
  type PrepareSignedBatchInput,
  type PreparedSignedBatch,
  DELIVERY_FAILURE_REASONS,
  DELIVERY_INDEX_MIN_RETENTION_MS,
  DELIVERY_MODULE,
  OUTBOX_DEST_KINDS,
  OUTBOX_ENTRY_TTL_MS,
  OUTBOX_KINDS,
  OUTBOX_MAX_ACTIVE_PER_HOSTED_VAULT,
  OUTBOX_MAX_ACTIVE_PER_PEER,
  OUTBOX_PAUSED_REASONS,
  OUTBOX_STATES,
  canonicalDestinationId,
  circuitBreakerRepo,
  circuitStateRecordSchema,
  deliveryFailedEvent,
  deliveryIndexRecordSchema,
  deliveryIndexRepo,
  outboxDestinationSchema,
  peerOutboxMachine,
  peerOutboxRecordSchema,
  peerOutboxRepo,
  type CircuitStateRecord,
  type DeliveryFailureReason,
  type DeliveryIndexRecord,
  type OutboxDestination,
  type OutboxDestinationKind,
  type OutboxEntryKind,
  type OutboxPausedReason,
  type OutboxState,
  type PeerOutboxRecord,
};

const TOMBSTONE_TYPE = 'classrup.federation.tombstone/v1';
const ACK_TYPE = 'classrup.federation.ack/v1';
const LISTING_TYPE = 'classrup.bazaar.listing/v1';
const NON_TERMINAL_STATES: ReadonlySet<OutboxState> = new Set(['prepared', 'transport_acknowledged', 'paused']);

export interface BatchDeliveryItemReply {
  readonly cid: string;
  readonly outcome: 'accepted' | 'duplicate' | 'buffered' | 'hidden' | 'quarantined' | 'rejected';
  readonly code?: string;
  readonly retryable?: boolean;
  readonly receipt?: RelayReceipt;
}

export type BatchTransportResult =
  | { readonly ok: true; readonly results: readonly BatchDeliveryItemReply[] }
  | { readonly ok: false; readonly status: 429; readonly retryAfterMs: number }
  | {
      readonly ok: false;
      readonly status?: number;
      readonly reason: 'timeout' | 'unreachable' | 'server_error';
      readonly code?: string;
    };

export interface DeliveryTransportPort {
  sendBatch(batch: PreparedSignedBatch): Promise<BatchTransportResult>;
}

export interface DeliveryOptions {
  readonly mode?: 'relay' | 'vault';
  /** Signing credentials used to build RFC 9421 signed batches during `dispatch`. */
  readonly signingKey?: Uint8Array;
  readonly keyId?: string;
  readonly requestProfile?: RequestProfile;
  /** Target inbox URI resolver for a peer destinationId (defaults to `${peer.baseUrl}/fed/v1/inbox`). */
  readonly resolveTargetUri?: (destinationId: string) => string | undefined;
  /** Transport called by `federation.outbox.dispatch`. */
  readonly transport?: DeliveryTransportPort;
  /** Optional receipt signature verifier (V05). Defaults to digest/cid/destination consistency check. */
  readonly verifyReceipt?: (receipt: RelayReceipt, expectedDigest: string, entry: PeerOutboxRecord) => boolean | Promise<boolean>;
  /** Optional feature flag F11 check. Defaults to true. */
  readonly isFederationEnabled?: () => boolean | Promise<boolean>;
  /** Optional containment sentinel `federation_off` check (V13). */
  readonly isFederationKilled?: () => boolean | Promise<boolean>;
  /** Optional consent check for public forwarding (V09 / V12). */
  readonly checkForwardConsent?: (authorDid: string, destinationId: string, type: string) => boolean | Promise<boolean>;
  /** Optional hook invoked when `acknowledge` records a verified counterparty ack. */
  readonly onPeerAcknowledged?: (input: { readonly entryId: string; readonly ackCid: string; readonly verification: unknown }) => Promise<void> | void;
  readonly circuitConfig?: CircuitBreakerConfig;
  readonly random?: () => number;
}

function recordDeliveryIndex(
  tx: WriteScope,
  cid: string,
  destinationId: string,
  nowMs: number,
  targetType: string | undefined,
  mode: 'delivered' | 'pulled',
): void {
  const idxRepo = tx.repo(deliveryIndexRepo);
  const id = `${cid}|${destinationId}`;
  const existing = idxRepo.get(id);
  const now = toIso(nowMs);
  const retainUntil = toIso(nowMs + Math.max(DELIVERY_INDEX_MIN_RETENTION_MS, maxAgeOf(targetType ?? '') ?? 0));
  const next: DeliveryIndexRecord = {
    id,
    cid,
    destinationId,
    ...(existing?.data.deliveredAt ? { deliveredAt: existing.data.deliveredAt } : {}),
    ...(existing?.data.pulledAt ? { pulledAt: existing.data.pulledAt } : {}),
    ...(mode === 'delivered' ? { deliveredAt: now } : { pulledAt: now }),
    retainUntil,
  };
  idxRepo.put(id, next, { expectedRevision: existing?.revision ?? 0 });
}

/** Pauses prepared entries for a destination (or all peer_relay entries when destinationId is omitted). */
export function pauseOutboxEntries(
  tx: WriteScope,
  reason: OutboxPausedReason,
  nowMs: number,
  destinationId?: string,
): Result<number, AppError> {
  const repo = tx.repo(peerOutboxRepo);
  const now = toIso(nowMs);
  let count = 0;
  for (const row of collectAllOutboxEntries(repo)) {
    if (row.data.state !== 'prepared') continue;
    if (destinationId !== undefined && row.data.destinationId !== destinationId) continue;
    if (destinationId === undefined && row.data.destinationKind !== 'peer_relay') continue;
    const saved = repo.put(
      row.id,
      { ...row.data, state: 'paused', pausedReason: reason, updatedAt: now },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    count += 1;
  }
  return ok(count);
}

/** Resumes paused entries matching `reason` (and optional `destinationId`) back to `prepared`. */
export function resumeOutboxEntries(
  tx: WriteScope,
  reason: OutboxPausedReason,
  nowMs: number,
  destinationId?: string,
): Result<number, AppError> {
  const repo = tx.repo(peerOutboxRepo);
  const now = toIso(nowMs);
  let count = 0;
  for (const row of collectAllOutboxEntries(repo)) {
    if (row.data.state !== 'paused' || row.data.pausedReason !== reason) continue;
    if (destinationId !== undefined && row.data.destinationId !== destinationId) continue;
    const { pausedReason: _cleared, ...rest } = row.data;
    const saved = repo.put(
      row.id,
      { ...rest, state: 'prepared', nextAttemptAt: now, updatedAt: now },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    count += 1;
  }
  return ok(count);
}

/** Expires entries past their 7-day `expiresAt` per spec: prepared -> failed, transport_acknowledged -> delivered, paused -> cancelled. */
export function expireOutboxEntries(
  tx: WriteScope,
  nowMs: number,
  emitFailed?: (entry: PeerOutboxRecord) => void,
): Result<{ readonly failed: number; readonly delivered: number; readonly cancelled: number }, AppError> {
  const repo = tx.repo(peerOutboxRepo);
  const now = toIso(nowMs);
  let failed = 0;
  let delivered = 0;
  let cancelled = 0;
  for (const row of collectAllOutboxEntries(repo)) {
    const e = row.data;
    if (!NON_TERMINAL_STATES.has(e.state) || Date.parse(e.expiresAt) > nowMs) continue;
    if (e.state === 'prepared') {
      const saved = repo.put(row.id, { ...e, state: 'failed', lastErrorCode: 'EXPIRED', updatedAt: now }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      emitFailed?.(saved.value.data);
      failed += 1;
    } else if (e.state === 'transport_acknowledged') {
      const saved = repo.put(row.id, { ...e, state: 'delivered', updatedAt: now }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      delivered += 1;
    } else if (e.state === 'paused') {
      const saved = repo.put(row.id, { ...e, state: 'cancelled', lastErrorCode: 'EXPIRED', updatedAt: now }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      emitFailed?.(saved.value.data);
      cancelled += 1;
    }
  }
  return ok({ failed, delivered, cancelled });
}

/** Builds all 7 F11.S02.M01 commands and queries for registration on the kernel Bus. */
export function deliveryDefinitions(options: DeliveryOptions = {}) {
  const mode = options.mode ?? 'relay';

  function emitFailed(
    ctx: CommandContext,
    entry: PeerOutboxRecord,
    revision: number,
    reason: DeliveryFailureReason,
    code?: string,
  ): void {
    ctx.emit(deliveryFailedEvent, {
      aggregate: { type: 'peer_outbox', id: entry.id },
      revision,
      payload: {
        entryId: entry.id,
        cid: entry.cid,
        destinationKind: entry.destinationKind,
        destinationId: entry.destinationId,
        reason,
        ...(code ? { code } : {}),
        attempts: entry.attempts,
        receiptSeen: entry.transportReceipt !== undefined,
      },
    });
  }

  function findStoredStatement(ctx: CommandContext | QueryContext, cid: string): {
    readonly kind: OutboxEntryKind;
    readonly audience: 'public' | 'participants';
    readonly type: string;
    readonly author: string;
    readonly sourceKind: string;
    readonly recipients?: readonly { readonly did: string }[];
    readonly envelope: ProtocolEnvelope;
  } | null {
    const rRepo = ctx.tx.repo(federatedRecordRepo);
    const rPage = rRepo.query({ where: { cid }, limit: 10 });
    if (rPage.ok) {
      const rec = rPage.value.items.find((r) => r.data.status === 'accepted' && r.data.envelope !== undefined);
      if (rec && rec.data.envelope) {
        return {
          kind: rec.data.type === TOMBSTONE_TYPE ? 'tombstone' : 'record',
          audience: rec.data.audience === 'participants' ? 'participants' : 'public',
          type: rec.data.type,
          author: rec.data.author,
          sourceKind: rec.data.sourceKind,
          ...(rec.data.recipients ? { recipients: rec.data.recipients } : {}),
          envelope: rec.data.envelope as ProtocolEnvelope,
        };
      }
    }
    const tRepo = ctx.tx.repo(tombstoneRepo);
    const tPage = tRepo.query({ where: { cid }, limit: 10 });
    if (tPage.ok) {
      const stone = tPage.value.items.find((t) => t.data.status === 'applied' || t.data.status === 'pending_target');
      if (stone && stone.data.envelope) {
        return {
          kind: 'tombstone',
          audience: 'public',
          type: TOMBSTONE_TYPE,
          author: stone.data.author,
          sourceKind: 'local',
          envelope: stone.data.envelope as ProtocolEnvelope,
        };
      }
    }
    return null;
  }

  const enqueue = defineCommand({
    name: 'federation.outbox.enqueue',
    module: DELIVERY_MODULE,
    capability: 'federation.outbox.enqueue',
    idempotent: true,
    input: z.strictObject({
      cid: z.string().min(1).max(200),
      destinations: z.array(outboxDestinationSchema).min(1).max(10),
    }),
    async handler(ctx: CommandContext, input) {
      const stmt = findStoredStatement(ctx, input.cid);
      if (!stmt) return err(appError('NOT_FOUND', { params: { cid: input.cid } }));

      // One-hop rule (V03): a record received from a peer relay is NEVER queued to another peer relay.
      const isFromPeer = stmt.sourceKind === 'peer_relay';
      const nowMs = ctx.clock.now();
      const now = toIso(nowMs);
      const oRepo = ctx.tx.repo(peerOutboxRepo);
      const existingEntries = collectAllOutboxEntries(oRepo);
      const peersPage = ctx.tx.repo(peerRepo).query({ limit: 500 });
      const peers = peersPage.ok ? peersPage.value.items : [];

      const bPage = ctx.tx.repo(blockRuleRepo).query({ where: { status: 'active' }, limit: 500 });
      const activeBlockRules = bPage.ok ? bPage.value.items.map((r) => r.data) : [];

      const killed = options.isFederationKilled ? await options.isFederationKilled() : false;
      const flagOn = options.isFederationEnabled ? await options.isFederationEnabled() : true;

      const created: { id: string; destination: string; state: 'prepared' | 'paused' }[] = [];

      for (const dest of input.destinations) {
        // V03: audience/destination kind matching.
        if (stmt.audience === 'participants' && dest.kind !== 'recipient_mailbox') {
          return deliveryErr('FEDERATION_DESTINATION_INVALID', { reason: 'participants_require_mailbox' });
        }
        if (stmt.audience === 'public' && dest.kind === 'recipient_mailbox') {
          return deliveryErr('FEDERATION_DESTINATION_INVALID', { reason: 'public_not_mailbox' });
        }
        if (dest.kind === 'peer_relay') {
          if (isFromPeer) {
            return deliveryErr('FEDERATION_DESTINATION_INVALID', { reason: 'no_multi_hop_forwarding' });
          }
          if (!flagOn) {
            return deliveryErr('FEDERATION_DESTINATION_INVALID', { reason: 'federation_flag_off' });
          }
          // V02: active allowlisted peer with direction outbound or both.
          const peer = peers.find((p) => p.data.relayId === dest.relayId && p.data.kind === 'peer_relay');
          if (peer && (peer.data.status !== 'active' || peer.data.direction === 'inbound')) {
            return trustErr('FEDERATION_PEER_NOT_ALLOWED');
          }
          // V12: forwarding opt-in + consent for non-tombstone public records.
          if (stmt.kind === 'record') {
            const payloadObj = (stmt.envelope.payload ?? {}) as Record<string, unknown>;
            if (stmt.type === LISTING_TYPE && payloadObj['federationOptIn'] !== true) {
              return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cid', code: 'FEDERATION_NOT_OPTED_IN' }] }));
            }
            if (options.checkForwardConsent) {
              let granted = false;
              try {
                granted = await options.checkForwardConsent(stmt.author, dest.relayId, stmt.type);
              } catch {
                return err(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'privacy_consent' } }));
              }
              if (!granted) {
                return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cid', code: 'FEDERATION_NOT_OPTED_IN' }] }));
              }
            }
          }
        } else if (dest.kind === 'recipient_mailbox') {
          if (!dest.mailboxId || !dest.recipientDid) {
            return deliveryErr('FEDERATION_RECIPIENT_UNRESOLVED');
          }
        } else if (dest.kind === 'selected_relay' && options.checkForwardConsent && stmt.kind === 'record') {
          let granted = false;
          try {
            granted = await options.checkForwardConsent(stmt.author, dest.relayId, stmt.type);
          } catch {
            return err(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'privacy_consent' } }));
          }
          if (!granted) {
            return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cid', code: 'FEDERATION_NOT_OPTED_IN' }] }));
          }
        }

        // V08: destination not blocked by an active peer block rule.
        const blocked = evaluateBlockRules(
          activeBlockRules,
          { peerRelayId: dest.relayId, author: stmt.author, cid: stmt.envelope.cid, contentHashes: [], type: stmt.type },
          nowMs,
        );
        if (blocked.decision === 'reject') {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'destinations', code: 'FEDERATION_NOT_ACCEPTED' }] }));
        }

        const destId = canonicalDestinationId(dest);
        // Idempotent per active (cid, destinationId).
        const dup = existingEntries.find(
          (e) => e.data.cid === input.cid && e.data.destinationId === destId && NON_TERMINAL_STATES.has(e.data.state),
        );
        if (dup) {
          created.push({
            id: dup.id,
            destination: destId,
            state: dup.data.state === 'paused' ? 'paused' : 'prepared',
          });
          continue;
        }

        const activeForPeer = existingEntries.filter(
          (e) => e.data.destinationId === destId && NON_TERMINAL_STATES.has(e.data.state),
        ).length;
        if (activeForPeer >= OUTBOX_MAX_ACTIVE_PER_PEER) {
          return err(appError('RATE_LIMITED', { params: { limit: OUTBOX_MAX_ACTIVE_PER_PEER } }));
        }
        if (mode === 'relay') {
          const activeForAuthor = existingEntries.filter(
            (e) => e.data.destinationKind === 'peer_relay' && NON_TERMINAL_STATES.has(e.data.state),
          ).length;
          if (activeForAuthor >= OUTBOX_MAX_ACTIVE_PER_HOSTED_VAULT * 10) {
            return err(appError('RATE_LIMITED'));
          }
        }

        const entryId = ctx.ids.next();
        const initialState: 'prepared' | 'paused' = dest.kind === 'peer_relay' && killed ? 'paused' : 'prepared';
        const record: PeerOutboxRecord = {
          id: entryId,
          tenantId: ctx.tenantId,
          cid: input.cid,
          kind: stmt.kind,
          destinationKind: dest.kind,
          destinationId: destId,
          audience: stmt.audience,
          ...(dest.recipientDid ? { recipientDid: dest.recipientDid } : {}),
          state: initialState,
          ...(initialState === 'paused' ? { pausedReason: 'federation_killed' as const } : {}),
          attempts: 0,
          roundsCompleted: 0,
          nextAttemptAt: now,
          expiresAt: toIso(nowMs + OUTBOX_ENTRY_TTL_MS),
          createdAt: now,
          updatedAt: now,
        };
        const saved = oRepo.put(entryId, record, { expectedRevision: 0 });
        if (!saved.ok) return saved;
        created.push({ id: entryId, destination: destId, state: initialState });
      }

      return ok({ entries: created });
    },
  });

  const retry = defineCommand({
    name: 'federation.outbox.retry',
    module: DELIVERY_MODULE,
    capability: 'federation.outbox.retry',
    idempotent: true,
    input: z.strictObject({
      entryId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(peerOutboxRepo);
      const row = repo.get(input.entryId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.state !== 'failed') {
        return err(appError('CONFLICT_STATE', { params: { state: row.data.state } }));
      }

      const nowMs = ctx.clock.now();
      const now = toIso(nowMs);
      const newEntryId = ctx.ids.next();
      const fresh: PeerOutboxRecord = {
        id: newEntryId,
        tenantId: row.data.tenantId,
        cid: row.data.cid,
        kind: row.data.kind,
        destinationKind: row.data.destinationKind,
        destinationId: row.data.destinationId,
        audience: row.data.audience,
        ...(row.data.recipientDid ? { recipientDid: row.data.recipientDid } : {}),
        state: 'prepared',
        attempts: 0,
        roundsCompleted: 0,
        nextAttemptAt: now,
        expiresAt: toIso(nowMs + OUTBOX_ENTRY_TTL_MS),
        createdAt: now,
        updatedAt: now,
      };
      const saved = repo.put(newEntryId, fresh, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ entryId: row.id, revision: row.revision, newEntryId });
    },
  });

  const cancel = defineCommand({
    name: 'federation.outbox.cancel',
    module: DELIVERY_MODULE,
    capability: 'federation.outbox.cancel',
    idempotent: true,
    input: z.strictObject({
      entryId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(peerOutboxRepo);
      const row = repo.get(input.entryId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nextState = peerOutboxMachine.next(row.data.state, 'cancel');
      if (!nextState.ok) return nextState;
      const saved = repo.put(
        row.id,
        { ...row.data, state: nextState.value, updatedAt: toIso(ctx.clock.now()) },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;
      return ok({ entryId: row.id, revision: saved.value.revision });
    },
  });

  const acknowledge = defineCommand({
    name: 'federation.outbox.acknowledge',
    module: DELIVERY_MODULE,
    capability: 'federation.outbox.acknowledge',
    idempotent: true,
    input: z.strictObject({
      ack: z.unknown(),
      verification: z.strictObject({
        signerDid: z.string().min(8).max(200),
        keyId: z.string().min(1).max(200),
        keyStatus: z.enum(['active', 'revoked', 'unknown']),
        checkedAt: z.string(),
      }),
    }),
    async handler(ctx: CommandContext, input) {
      if (input.ack === null || typeof input.ack !== 'object' || Array.isArray(input.ack)) {
        return deliveryErr('FEDERATION_RECEIPT_INVALID');
      }
      const verified = verifyProtocolEnvelope(JSON.stringify(input.ack));
      if (!verified.ok) return deliveryErr('FEDERATION_RECEIPT_INVALID');
      const ackEnv = input.ack as ProtocolEnvelope;
      if (ackEnv.type !== ACK_TYPE || input.verification.keyStatus !== 'active') {
        return deliveryErr('FEDERATION_RECEIPT_INVALID');
      }
      const payload = (ackEnv.payload ?? {}) as Record<string, unknown>;
      const ackedCid = typeof payload['ackedCid'] === 'string' ? payload['ackedCid'] : undefined;
      if (!ackedCid) return deliveryErr('FEDERATION_RECEIPT_INVALID');

      const repo = ctx.tx.repo(peerOutboxRepo);
      const match = collectAllOutboxEntries(repo).find(
        (e) =>
          e.data.cid === ackedCid &&
          e.data.audience === 'participants' &&
          (e.data.recipientDid === undefined || e.data.recipientDid === ackEnv.author),
      );
      if (!match) return err(appError('NOT_FOUND'));
      if (match.data.state === 'peer_accepted') {
        return ok({ outboxEntryId: match.id, state: 'peer_accepted' as const });
      }
      // V06: signer must match recipient of the acknowledged statement.
      if (match.data.recipientDid !== undefined && match.data.recipientDid !== ackEnv.author) {
        return deliveryErr('FEDERATION_RECEIPT_INVALID');
      }
      if (match.data.state !== 'transport_acknowledged' && match.data.state !== 'prepared') {
        return err(appError('CONFLICT_STATE', { params: { state: match.data.state } }));
      }
      const now = toIso(ctx.clock.now());
      const saved = repo.put(
        match.id,
        { ...match.data, state: 'peer_accepted', ackCid: ackEnv.cid, updatedAt: now },
        { expectedRevision: match.revision },
      );
      if (!saved.ok) return saved;
      if (options.onPeerAcknowledged) {
        await options.onPeerAcknowledged({
          entryId: match.id,
          ackCid: ackEnv.cid,
          verification: input.verification,
        });
      }
      return ok({ outboxEntryId: match.id, state: 'peer_accepted' as const });
    },
  });

  const dispatch = defineCommand({
    name: 'federation.outbox.dispatch',
    module: DELIVERY_MODULE,
    capability: 'federation.outbox.dispatch',
    idempotent: true,
    input: z.strictObject({
      destinationId: z.string().min(1).max(256),
      limit: z.int().min(1).max(DELIVERY_MAX_BATCH_ENVELOPES).default(DELIVERY_MAX_BATCH_ENVELOPES),
    }),
    async handler(ctx: CommandContext, input) {
      const nowMs = ctx.clock.now();
      const now = toIso(nowMs);

      // V13: containment sentinel federation_off pauses peer_relay entries and blocks dispatch.
      if (options.isFederationKilled && (await options.isFederationKilled())) {
        pauseOutboxEntries(ctx.tx, 'federation_killed', nowMs, input.destinationId);
        return err(appError('FEATURE_DISABLED', { params: { reason: 'federation_killed' } }));
      }

      // Evaluate circuit breaker state for destination.
      const cbRepo = ctx.tx.repo(circuitBreakerRepo);
      const cbRow = cbRepo.get(input.destinationId);
      const cbCheck = evaluateCircuit(cbRow?.data ?? initialCircuitState(input.destinationId), nowMs);
      if (!cbCheck.allowed) {
        return err(appError('DEPENDENCY_UNAVAILABLE', { retryAfterMs: cbCheck.retryAfterMs, params: { circuit: 'open' } }));
      }
      let cbState = cbCheck.state;

      const repo = ctx.tx.repo(peerOutboxRepo);
      const due = collectAllOutboxEntries(repo)
        .filter(
          (r) =>
            r.data.destinationId === input.destinationId &&
            r.data.state === 'prepared' &&
            Date.parse(r.data.expiresAt) > nowMs &&
            (!r.data.nextAttemptAt || Date.parse(r.data.nextAttemptAt) <= nowMs),
        )
        .sort((a, b) => Date.parse(a.data.createdAt) - Date.parse(b.data.createdAt))
        .slice(0, input.limit);

      if (due.length === 0) {
        return ok({ sent: 0, receipts: 0, delivered: 0, failed: 0 });
      }

      // Resolve envelopes from F11.S01.M02 store (entries never hold copies of payloads).
      const activeRows: typeof due = [];
      const envelopes: ProtocolEnvelope[] = [];
      let failed = 0;
      for (const row of due) {
        const stmt = findStoredStatement(ctx, row.data.cid);
        if (!stmt) {
          const saved = repo.put(row.id, { ...row.data, state: 'cancelled', updatedAt: now }, { expectedRevision: row.revision });
          if (saved.ok) failed += 1;
          continue;
        }
        activeRows.push(row);
        envelopes.push(stmt.envelope);
      }

      if (envelopes.length === 0) {
        return ok({ sent: 0, receipts: 0, delivered: 0, failed });
      }
      if (!options.transport || !options.signingKey || !options.keyId) {
        return err(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'delivery_transport' } }));
      }

      const targetUri =
        options.resolveTargetUri?.(input.destinationId) ??
        (() => {
          const p = ctx.tx.repo(peerRepo).query({ where: { relayId: input.destinationId }, limit: 1 });
          return p.ok && p.value.items[0] ? `${p.value.items[0].data.baseUrl}/fed/v1/inbox` : undefined;
        })();
      if (!targetUri) {
        return err(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'peer_target_uri' } }));
      }

      const batchId = ctx.ids.next();
      const prepared = prepareSignedBatch({
        batchId,
        envelopes,
        targetUri,
        signingKey: options.signingKey,
        keyId: options.keyId,
        nowMs,
        profile: options.requestProfile ?? 'relay',
      });
      if (!prepared.ok) return prepared;

      const reply = await options.transport.sendBatch(prepared.value);

      if (!reply.ok) {
        if ('retryAfterMs' in reply) {
          // 429 waits for retryAfterMs without burning an attempt!
          const nextAt = toIso(nowMs + Math.max(1000, reply.retryAfterMs));
          for (const row of activeRows) {
            repo.put(row.id, { ...row.data, nextAttemptAt: nextAt, lastErrorCode: 'RATE_LIMITED', updatedAt: now }, { expectedRevision: row.revision });
          }
          return ok({ sent: 0, receipts: 0, delivered: 0, failed });
        }

        cbState = recordCircuitFailure(cbState, nowMs, options.circuitConfig);
        cbRepo.put(input.destinationId, cbState, { expectedRevision: cbRow?.revision ?? 0 });

        for (const row of activeRows) {
          const decision = computeDeliveryBackoff(row.data.attempts, row.data.roundsCompleted, options.random);
          const sentDigest = prepared.value.sentDigests[row.data.cid];
          const errCode = reply.code ?? reply.reason.toUpperCase();
          if (decision.exhausted || Date.parse(row.data.expiresAt) <= nowMs + decision.delayMs) {
            const updated: PeerOutboxRecord = {
              ...row.data,
              state: 'failed',
              attempts: decision.nextAttempts,
              roundsCompleted: decision.nextRoundsCompleted,
              lastErrorCode: errCode,
              ...(sentDigest ? { sentDigest } : {}),
              updatedAt: now,
            };
            const saved = repo.put(row.id, updated, { expectedRevision: row.revision });
            if (saved.ok) {
              emitFailed(ctx, updated, saved.value.revision, decision.exhausted ? 'retry_exhausted' : reply.reason, updated.lastErrorCode);
              failed += 1;
            }
          } else {
            repo.put(
              row.id,
              {
                ...row.data,
                attempts: decision.nextAttempts,
                roundsCompleted: decision.nextRoundsCompleted,
                nextAttemptAt: toIso(nowMs + decision.delayMs),
                lastErrorCode: errCode,
                ...(sentDigest ? { sentDigest } : {}),
                updatedAt: now,
              },
              { expectedRevision: row.revision },
            );
          }
        }
        return ok({ sent: activeRows.length, receipts: 0, delivered: 0, failed });
      }

      cbState = recordCircuitSuccess(cbState, options.circuitConfig);
      cbRepo.put(input.destinationId, cbState, { expectedRevision: cbRow?.revision ?? 0 });

      const byCid = new Map(reply.results.map((item) => [item.cid, item]));
      let receipts = 0;
      let delivered = 0;

      for (const row of activeRows) {
        const sentDigest = prepared.value.sentDigests[row.data.cid]!;
        const outcome = byCid.get(row.data.cid);
        if (!outcome) {
          const decision = computeDeliveryBackoff(row.data.attempts, row.data.roundsCompleted, options.random);
          repo.put(
            row.id,
            {
              ...row.data,
              attempts: decision.nextAttempts,
              roundsCompleted: decision.nextRoundsCompleted,
              nextAttemptAt: toIso(nowMs + decision.delayMs),
              sentDigest,
              updatedAt: now,
            },
            { expectedRevision: row.revision },
          );
          continue;
        }

        if (outcome.receipt) {
          const receiptOk = options.verifyReceipt
            ? await options.verifyReceipt(outcome.receipt, sentDigest, row.data)
            : outcome.receipt.digest === sentDigest &&
              (outcome.receipt.cid === undefined || outcome.receipt.cid === row.data.cid) &&
              outcome.receipt.destination === row.data.destinationId;
          if (!receiptOk) {
            return deliveryErr('FEDERATION_RECEIPT_INVALID');
          }
          // Check receipt equivocation: prior receipt for same cid with conflicting outcome.
          if (row.data.transportReceipt && row.data.transportReceipt.outcome !== outcome.outcome) {
            const eqUpdated: PeerOutboxRecord = {
              ...row.data,
              state: 'failed',
              attempts: row.data.attempts + 1,
              lastErrorCode: 'FEDERATION_RECEIPT_INVALID',
              sentDigest,
              updatedAt: now,
            };
            const saved = repo.put(row.id, eqUpdated, { expectedRevision: row.revision });
            if (saved.ok) {
              emitFailed(ctx, eqUpdated, saved.value.revision, 'receipt_equivocation', 'FEDERATION_RECEIPT_INVALID');
              failed += 1;
            }
            continue;
          }
          receipts += 1;
        }

        if (outcome.outcome === 'accepted' || outcome.outcome === 'duplicate' || outcome.outcome === 'hidden' || outcome.outcome === 'quarantined') {
          const updated: PeerOutboxRecord = {
            ...row.data,
            state: 'delivered',
            attempts: row.data.attempts + 1,
            sentDigest,
            ...(outcome.receipt ? { transportReceipt: { receipt: outcome.receipt, outcome: outcome.outcome } } : {}),
            updatedAt: now,
          };
          const saved = repo.put(row.id, updated, { expectedRevision: row.revision });
          if (saved.ok) {
            recordDeliveryIndex(ctx.tx, row.data.cid, row.data.destinationId, nowMs, undefined, 'delivered');
            delivered += 1;
          }
        } else if (outcome.outcome === 'buffered') {
          repo.put(
            row.id,
            {
              ...row.data,
              state: 'transport_acknowledged',
              attempts: row.data.attempts + 1,
              sentDigest,
              ...(outcome.receipt ? { transportReceipt: { receipt: outcome.receipt, outcome: outcome.outcome } } : {}),
              updatedAt: now,
            },
            { expectedRevision: row.revision },
          );
        } else if (outcome.retryable) {
          const decision = computeDeliveryBackoff(row.data.attempts, row.data.roundsCompleted, options.random);
          repo.put(
            row.id,
            {
              ...row.data,
              attempts: decision.nextAttempts,
              roundsCompleted: decision.nextRoundsCompleted,
              nextAttemptAt: toIso(nowMs + decision.delayMs),
              lastErrorCode: outcome.code ?? 'DEPENDENCY_UNAVAILABLE',
              sentDigest,
              updatedAt: now,
            },
            { expectedRevision: row.revision },
          );
        } else {
          const updated: PeerOutboxRecord = {
            ...row.data,
            state: 'failed',
            attempts: row.data.attempts + 1,
            lastErrorCode: outcome.code ?? 'REJECTED',
            sentDigest,
            updatedAt: now,
          };
          const saved = repo.put(row.id, updated, { expectedRevision: row.revision });
          if (saved.ok) {
            emitFailed(ctx, updated, saved.value.revision, 'rejected', updated.lastErrorCode);
            failed += 1;
          }
        }
      }

      return ok({ sent: activeRows.length, receipts, delivered, failed });
    },
  });

  const list = defineQuery({
    name: 'federation.outbox.list',
    module: DELIVERY_MODULE,
    capability: 'federation.outbox.read',
    input: z.strictObject({
      state: z.enum(OUTBOX_STATES).optional(),
      destinationId: z.string().min(1).max(256).optional(),
      cid: z.string().min(1).max(200).optional(),
      cursor: z.string().max(2000).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx: QueryContext, input) {
      const repo = ctx.tx.repo(peerOutboxRepo);
      const where: Partial<Record<'state' | 'destinationId' | 'cid', string>> = {};
      if (input.state !== undefined) where.state = input.state;
      if (input.destinationId !== undefined) where.destinationId = input.destinationId;
      if (input.cid !== undefined) where.cid = input.cid;
      const page = repo.query({
        where,
        limit: input.limit,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map((r) => ({ ...r.data, revision: r.revision })),
        ...(page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const pull = defineQuery({
    name: 'federation.outbox.pull',
    module: DELIVERY_MODULE,
    capability: 'federation.outbox.pull',
    input: z.strictObject({
      since: z.string().max(2000).optional(),
      author: z.string().min(8).max(200).optional(),
      limit: z.int().min(1).max(DELIVERY_MAX_BATCH_ENVELOPES).default(DELIVERY_MAX_BATCH_ENVELOPES),
    }),
    async handler(ctx: QueryContext, input) {
      if (options.isFederationKilled && (await options.isFederationKilled())) {
        return err(appError('FEATURE_DISABLED', { params: { reason: 'federation_killed' } }));
      }
      if (options.isFederationEnabled && !(await options.isFederationEnabled())) {
        return err(appError('FEATURE_DISABLED', { params: { flag: 'F11' } }));
      }
      if (input.author !== undefined && !didKeyDecode(input.author).ok) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'author', code: 'invalid_did' }] }));
      }

      // Collect public accepted records + applied author tombstones in deterministic (receivedAt, cid) cursor order.
      const entries: { key: string; envelope: ProtocolEnvelope }[] = [];
      const seenCids = new Set<string>();

      const rPage = ctx.tx.repo(federatedRecordRepo).query({ where: { status: 'accepted' }, limit: 500 });
      if (rPage.ok) {
        for (const r of rPage.value.items) {
          if (r.data.audience !== 'public' || !r.data.envelope) continue;
          if (input.author !== undefined && r.data.author !== input.author) continue;
          seenCids.add(r.data.cid);
          entries.push({ key: `${r.data.receivedAt}|${r.data.cid}`, envelope: r.data.envelope as ProtocolEnvelope });
        }
      }
      const tPage = ctx.tx.repo(tombstoneRepo).query({ where: { status: 'applied' }, limit: 500 });
      if (tPage.ok) {
        for (const t of tPage.value.items) {
          if (t.data.kind !== 'tombstone' || !t.data.envelope || seenCids.has(t.data.cid)) continue;
          if (input.author !== undefined && t.data.author !== input.author) continue;
          entries.push({ key: `${t.data.createdAt}|${t.data.cid}`, envelope: t.data.envelope as ProtocolEnvelope });
        }
      }

      entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const filtered = input.since ? entries.filter((e) => e.key > input.since!) : entries;
      const slice = filtered.slice(0, input.limit);
      const nextCursor = filtered.length > input.limit ? slice[slice.length - 1]?.key : slice[slice.length - 1]?.key ?? input.since;
      return ok({
        envelopes: slice.map((s) => s.envelope),
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      });
    },
  });

  return {
    enqueue,
    retry,
    cancel,
    acknowledge,
    dispatch,
    list,
    pull,
    all: [enqueue, retry, cancel, acknowledge, dispatch, list, pull] as const,
  };
}
