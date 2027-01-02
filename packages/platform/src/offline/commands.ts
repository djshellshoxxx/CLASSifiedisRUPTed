// F15.S01.M01 Offline sync outbox & storage status: all 11 commands & queries + 1 event subscriber.
import {
  appError,
  bytesToBase64url,
  canonicalJson,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  fullJitterDelay,
  isDecodableDid,
  ok,
  type Actor,
  type AppError,
  type Result,
  type StoredRecord,
} from '@classrup/kernel';
import {
  OUTBOX_PORTS,
  type AckStorePort,
  type FederationTransportPort,
  type OutboxBroadcastPort,
  type ReadBackPort,
  type RebasePort,
  type ReceiptVerifierPort,
  type RelayMetadataPort,
  type RelayTransportPort,
  type StoragePersistencePort,
  type TransportDeliveryOutcome,
  type WebLockPort,
} from './ports.ts';
import {
  checkRelayKeyHistory,
  collectAllOutboxEntries,
  computeOutboxDigest,
  enqueueOutboxEntry,
  isReceiptCoveredByRestore,
  outboxRuntimeFromPorts,
  readOutboxMeta,
  verifyRelayReceiptV14,
  verifyRestoreAnnouncementV16,
  writeOutboxMeta,
} from './runtime.ts';
import {
  OUTBOX_BACKOFF_BASE_MS,
  OUTBOX_BACKOFF_CAP_MS,
  OUTBOX_EXPIRY_WARNING_WINDOW_MS,
  OUTBOX_LOCK_NAME,
  OUTBOX_MAX_ATTEMPTS,
  OUTBOX_MAX_LIFETIME_MS,
  OUTBOX_META_KEYS,
  OUTBOX_MODULE_ID,
  OUTBOX_REPLAY_WINDOW_MS,
  OUTBOX_SENDING_STUCK_MS,
  STORAGE_EVICTION_USAGE_THRESHOLD,
  STORAGE_EXPORT_OVERDUE_PERSISTED_DAYS,
  STORAGE_EXPORT_OVERDUE_UNPERSISTED_DAYS,
  canonicalDestinationForDescriptor,
  countByStateOutboxInput,
  countByStateOutboxOutput,
  deliverOutboxInput,
  deliverOutboxOutput,
  discardOutboxInput,
  discardOutboxOutput,
  enqueueOutboxInput,
  enqueueOutboxOutput,
  exportDirectOutboxInput,
  exportDirectOutboxOutput,
  extractRelayIdFromDestination,
  getStorageStatusInput,
  getStorageStatusOutput,
  isDirectDestination,
  listOutboxInput,
  listOutboxOutput,
  outboxDeletionCompletedView,
  outboxEntryMachine,
  outboxEntryRepo,
  outboxErrors,
  outboxMetaRepo,
  recordExportInput,
  recordExportOutput,
  recordPeerAckOutboxInput,
  recordPeerAckOutboxOutput,
  requestPersistenceInput,
  requestPersistenceOutput,
  resolveOutboxInput,
  resolveOutboxOutput,
  type OutboxEntry,
  type OutboxErrorDetail,
  type RelayKeyHistory,
} from './schema.ts';

export const CAP_OUTBOX_ENQUEUE = 'platform.outbox.enqueue';
export const CAP_OUTBOX_DELIVER = 'platform.outbox.deliver';
export const CAP_OUTBOX_EXPORT_DIRECT = 'platform.outbox.export_direct';
export const CAP_OUTBOX_RECORD_PEER_ACK = 'platform.outbox.record_peer_ack';
export const CAP_OUTBOX_RESOLVE = 'platform.outbox.resolve';
export const CAP_OUTBOX_DISCARD = 'platform.outbox.discard';
export const CAP_OUTBOX_READ = 'platform.outbox.read';
export const CAP_STORAGE_REQUEST_PERSISTENCE = 'platform.storage.request_persistence';
export const CAP_STORAGE_RECORD_EXPORT = 'platform.storage.record_export';
export const CAP_STORAGE_READ_STATUS = 'platform.storage.read_status';

/** Capability-to-role table for createRoleTableAuthz (vault local principal; storage.read_status works locked). */
export const OUTBOX_ROLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [CAP_OUTBOX_ENQUEUE]: ['member', 'operator', 'admin'],
  [CAP_OUTBOX_DELIVER]: ['member', 'operator', 'admin'],
  [CAP_OUTBOX_EXPORT_DIRECT]: ['member', 'operator', 'admin'],
  [CAP_OUTBOX_RECORD_PEER_ACK]: ['member', 'operator', 'admin'],
  [CAP_OUTBOX_RESOLVE]: ['member', 'operator', 'admin'],
  [CAP_OUTBOX_DISCARD]: ['member', 'operator', 'admin'],
  [CAP_OUTBOX_READ]: ['member', 'operator', 'admin'],
  [CAP_STORAGE_REQUEST_PERSISTENCE]: ['member', 'operator', 'admin'],
  [CAP_STORAGE_RECORD_EXPORT]: ['member', 'operator', 'admin'],
  [CAP_STORAGE_READ_STATUS]: ['*', 'anonymous'],
});

const DAY_MS = 86_400_000;
const QR_FRAME_CHARS = 1200;
const textEncoder = new TextEncoder();

function requirePrincipal(actor: Actor): Result<string, AppError> {
  if (actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
  const id = 'id' in actor ? actor.id : undefined;
  if (!id || !isDecodableDid(id)) return err(appError('UNAUTHENTICATED'));
  return ok(id);
}

function aggregateScopeKey(destination: string, aggregateKey: string): string {
  return `${destination}\u0001${aggregateKey}`;
}

function withoutKeys<T extends object, K extends keyof T>(obj: T, keys: readonly K[]): Omit<T, K> {
  const copy = { ...obj } as Record<string, unknown>;
  for (const k of keys) delete copy[k as string];
  return copy as Omit<T, K>;
}

// ------------------------------------------------------------------ Commands (8)

export const enqueueOutboxCommand = defineCommand({
  name: 'platform.outbox.enqueue',
  module: OUTBOX_MODULE_ID,
  capability: CAP_OUTBOX_ENQUEUE,
  input: enqueueOutboxInput,
  output: enqueueOutboxOutput,
  idempotent: false,
  surface: 'vault',
  auth: 'required',
  async handler(ctx, input) {
    return enqueueOutboxEntry(ctx.tx, {
      tenantId: ctx.tenantId,
      actor: ctx.actor,
      clock: ctx.clock,
      ids: ctx.ids,
      ports: ctx.ports,
    }, input);
  },
});

export const deliverOutboxCommand = defineCommand({
  name: 'platform.outbox.deliver',
  module: OUTBOX_MODULE_ID,
  capability: CAP_OUTBOX_DELIVER,
  input: deliverOutboxInput,
  output: deliverOutboxOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  async handler(ctx, input) {
    const principalRes = requirePrincipal(ctx.actor);
    if (!principalRes.ok) return principalRes;
    const principal = principalRes.value;

    const runtime = outboxRuntimeFromPorts(ctx.ports);
    const federationTransport = ctx.ports[OUTBOX_PORTS.federationTransport] as FederationTransportPort | undefined;
    const relayTransport = ctx.ports[OUTBOX_PORTS.relayTransport] as RelayTransportPort | undefined;
    const receiptVerifier = ctx.ports[OUTBOX_PORTS.receiptVerifier] as ReceiptVerifierPort | undefined;
    const relayMetadata = ctx.ports[OUTBOX_PORTS.relayMetadata] as RelayMetadataPort | undefined;
    const readBack = ctx.ports[OUTBOX_PORTS.readBack] as ReadBackPort | undefined;
    const webLock = ctx.ports[OUTBOX_PORTS.webLock] as WebLockPort | undefined;
    const broadcast = ctx.ports[OUTBOX_PORTS.broadcast] as OutboxBroadcastPort | undefined;

    const runDelivery = async (): Promise<Result<typeof deliverOutboxOutput._output, AppError>> => {
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const repo = ctx.tx.repo(outboxEntryRepo);

      const allRes = collectAllOutboxEntries(ctx.tx);
      if (!allRes.ok) return allRes;

      const mine: StoredRecord<OutboxEntry>[] = allRes.value.filter((r) => r.data.principal === principal);
      const updatedMap = new Map<string, StoredRecord<OutboxEntry>>();
      for (const r of mine) updatedMap.set(r.id, r);

      const saveEntry = (rec: StoredRecord<OutboxEntry>, next: OutboxEntry): Result<StoredRecord<OutboxEntry>, AppError> => {
        const res = repo.put(rec.id, next, { expectedRevision: rec.revision });
        if (!res.ok) return res;
        updatedMap.set(rec.id, res.value);
        return res;
      };

      // 1. Crash recovery (sending > 60 s -> prepared) & expiry sweep.
      for (const rec of [...updatedMap.values()]) {
        let cur = rec;
        const d = cur.data;
        if (d.state === 'sending' && nowMs - Date.parse(d.updatedAt) > OUTBOX_SENDING_STUCK_MS) {
          const recovered: OutboxEntry = { ...d, state: 'prepared', updatedAt: nowIso };
          const s = saveEntry(cur, recovered);
          if (!s.ok) return s;
          cur = s.value;
        }
        const currData = cur.data;
        if (
          (currData.state === 'prepared' || currData.state === 'sending' || currData.state === 'transport_acknowledged' || currData.state === 'conflict' || currData.state === 'failed')
          && nowMs >= Date.parse(currData.expiresAt)
        ) {
          const expiredOutcome = currData.state === 'transport_acknowledged' ? 'unconfirmed' : 'unsent';
          const expired: OutboxEntry = {
            ...currData,
            state: 'expired',
            expiredOutcome,
            payload: null,
            payloadBytes: 0,
            updatedAt: nowIso,
          };
          const s = saveEntry(cur, expired);
          if (!s.ok) return s;
          runtime.recordOutcome(expiredOutcome === 'unconfirmed' ? 'expired_unconfirmed' : 'expired_unsent');
          runtime.recordAge(nowMs - Date.parse(currData.createdAt));
        }
      }

      // 2. Relay key-history equivocation check (V15) and verified restore announcements (V16).
      const relayHistories = new Map<string, RelayKeyHistory>();
      const frozenRelays = new Set<string>();
      const relayIds = new Set<string>();
      for (const rec of updatedMap.values()) {
        const rid = extractRelayIdFromDestination(rec.data.destination);
        if (rid) relayIds.add(rid);
      }

      if (relayMetadata) {
        for (const relayId of relayIds) {
          const history = await relayMetadata.getKeyHistory(relayId);
          if (!history) continue;
          relayHistories.set(relayId, history);
          const histCheck = checkRelayKeyHistory(history);
          if (histCheck.frozen) {
            frozenRelays.add(relayId);
            writeOutboxMeta(ctx.tx, ctx.clock, `${OUTBOX_META_KEYS.relayViewPrefix}${relayId}`, {
              frozen: true,
              reason: histCheck.reason,
              fetchedAt: nowIso,
            });
            continue;
          }

          writeOutboxMeta(ctx.tx, ctx.clock, `${OUTBOX_META_KEYS.relayViewPrefix}${relayId}`, {
            frozen: false,
            fetchedAt: nowIso,
          });

          for (const announcement of history.restoreAnnouncements ?? []) {
            const verified = await verifyRestoreAnnouncementV16({
              announcement,
              keyHistory: history,
              verifier: receiptVerifier,
            });
            if (!verified.ok) {
              // Unsigned/invalid restore announcement is ignored (T29).
              continue;
            }
            for (const rec of [...updatedMap.values()]) {
              const d = rec.data;
              if ((d.state !== 'transport_acknowledged' && d.state !== 'completed') || !d.relayReceipt) continue;
              if (!isReceiptCoveredByRestore(d.relayReceipt, announcement)) continue;
              const movedHistory = [...(d.receiptHistory ?? []), d.relayReceipt].slice(-16);
              const cleaned = withoutKeys(d, ['relayReceipt', 'transportAcknowledgedAt', 'nextAttemptAt', 'failureReason', 'lastError', 'heldReason']);
              const requeued: OutboxEntry = {
                ...cleaned,
                state: 'prepared',
                attempts: 0,
                receiptHistory: movedHistory,
                updatedAt: nowIso,
              };
              const s = saveEntry(rec, requeued);
              if (!s.ok) return s;
              runtime.recordOutcome('restore_resend');
            }
          }
        }
      }

      // 3. Per-destination, per-aggregateKey FIFO delivery in ascending seq order.
      const ordered = [...updatedMap.values()].sort((a, b) => a.data.seq - b.data.seq);
      const blockedAggregates = new Set<string>();
      const busyDestinations = new Set<string>();

      let sent = 0;
      let transportAcknowledged = 0;
      let completed = 0;
      let held = 0;
      let conflict = 0;
      let failed = 0;

      // Seed barriers for entries already in sending/conflict/failed.
      for (const rec of ordered) {
        const d = rec.data;
        if (d.state === 'sending') {
          busyDestinations.add(d.destination);
          blockedAggregates.add(aggregateScopeKey(d.destination, d.aggregateKey));
        } else if (d.state === 'conflict' || d.state === 'failed') {
          blockedAggregates.add(aggregateScopeKey(d.destination, d.aggregateKey));
        }
      }

      for (const initialRec of ordered) {
        const rec = updatedMap.get(initialRec.id) ?? initialRec;
        const d = rec.data;
        const aggScope = aggregateScopeKey(d.destination, d.aggregateKey);

        if (d.state !== 'prepared') continue;

        // Direct transfers are never delivered automatically.
        if (isDirectDestination(d.destination)) continue;

        // Held entries wait without consuming attempts.
        if (d.heldReason !== undefined) {
          held += 1;
          blockedAggregates.add(aggScope);
          continue;
        }

        // Optional filters on deliver command.
        if (input.entryId !== undefined && rec.id !== input.entryId) continue;
        if (input.destination !== undefined && d.destination !== input.destination) continue;

        // Respect FIFO aggregate barrier and single-in-flight-per-destination rule.
        if (blockedAggregates.has(aggScope) || busyDestinations.has(d.destination)) {
          blockedAggregates.add(aggScope);
          continue;
        }

        const relayId = extractRelayIdFromDestination(d.destination);
        if (!relayId || frozenRelays.has(relayId)) {
          blockedAggregates.add(aggScope);
          continue;
        }

        // Respect backoff nextAttemptAt.
        if (d.nextAttemptAt !== undefined && Date.parse(d.nextAttemptAt) > nowMs) {
          blockedAggregates.add(aggScope);
          continue;
        }

        // V08: double check expiry at send time.
        if (nowMs >= Date.parse(d.expiresAt)) {
          const expired: OutboxEntry = {
            ...d,
            state: 'expired',
            expiredOutcome: 'unsent',
            payload: null,
            payloadBytes: 0,
            updatedAt: nowIso,
          };
          const s = saveEntry(rec, expired);
          if (!s.ok) return s;
          runtime.recordOutcome('expired_unsent');
          continue;
        }

        // V13: relay_command > 23 h since firstAttemptAt requires replay safety proof.
        if (d.kind === 'relay_command' && d.firstAttemptAt !== undefined && nowMs - Date.parse(d.firstAttemptAt) > OUTBOX_REPLAY_WINDOW_MS) {
          let replaySafe = false;
          if (d.replaySafety === 'expected_revision' && d.expectedRevision !== undefined) {
            replaySafe = true;
          } else if (d.replaySafety === 'deterministic_id' && d.resourceId !== undefined) {
            replaySafe = true;
          } else if (d.replaySafety === 'read_back' && readBack) {
            replaySafe = await readBack.isEffectAbsent(d);
          }
          if (!replaySafe) {
            const conflicted: OutboxEntry = {
              ...d,
              state: 'conflict',
              failureReason: 'unsafe_replay',
              lastError: {
                code: 'PLATFORM_OUTBOX_REPLAY_UNSAFE',
                status: 409,
                retryable: false,
              },
              updatedAt: nowIso,
            };
            const s = saveEntry(rec, conflicted);
            if (!s.ok) return s;
            conflict += 1;
            blockedAggregates.add(aggScope);
            runtime.recordOutcome('unsafe_replay');
            await runtime.logDelivery(nowIso, rec.id, 'conflict', d.attempts, 'PLATFORM_OUTBOX_REPLAY_UNSAFE');
            broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'conflict' });
            continue;
          }
        }

        // Select transport before mutating state to sending.
        const useFederation = d.kind === 'statement' && d.destinationDescriptor !== undefined && federationTransport !== undefined;
        if (!useFederation && relayTransport === undefined) {
          return err(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'outbox_transport' } }));
        }

        // Transition prepared -> sending.
        const sentDigest = await computeOutboxDigest(d.payload);
        const attemptNum = d.attempts + 1;
        const firstAttemptAt = d.firstAttemptAt ?? nowIso;
        const sendingState: OutboxEntry = {
          ...withoutKeys(d, ['nextAttemptAt', 'lastError', 'failureReason']),
          state: 'sending',
          attempts: attemptNum,
          firstAttemptAt,
          sentDigest,
          updatedAt: nowIso,
        };
        const sendingSaved = saveEntry(rec, sendingState);
        if (!sendingSaved.ok) return sendingSaved;
        const inFlight = sendingSaved.value;
        busyDestinations.add(d.destination);

        let outcome: TransportDeliveryOutcome;
        try {
          if (useFederation) {
            outcome = await federationTransport!.send({
              entryId: rec.id,
              destination: d.destination,
              descriptor: d.destinationDescriptor!,
              cid: d.cid,
              payload: d.payload,
              needsPeerAck: d.acknowledger === 'counterparty',
              sentDigest,
            });
          } else {
            outcome = await relayTransport!.send({
              entryId: rec.id,
              destination: d.destination,
              kind: d.kind,
              cid: d.cid,
              ...(d.idempotencyKey !== undefined ? { idempotencyKey: d.idempotencyKey } : {}),
              ...(d.expectedRevision !== undefined ? { expectedRevision: d.expectedRevision } : {}),
              ...(d.resourceId !== undefined ? { resourceId: d.resourceId } : {}),
              payload: d.payload,
              sentDigest,
            });
          }
        } catch {
          outcome = { outcome: 'error', code: 'DEPENDENCY_UNAVAILABLE', status: 503, retryable: true };
        }

        busyDestinations.delete(d.destination);

        if (outcome.outcome === 'hold') {
          // Hold for unresolved moved recipient: does not consume an attempt (T36).
          const heldEntry: OutboxEntry = {
            ...withoutKeys(inFlight.data, ['nextAttemptAt', 'lastError', 'failureReason', ...(d.firstAttemptAt === undefined ? ['firstAttemptAt' as const] : [])]),
            state: 'prepared',
            attempts: d.attempts,
            heldReason: 'recipient_unresolved',
            updatedAt: nowIso,
          };
          const s = saveEntry(inFlight, heldEntry);
          if (!s.ok) return s;
          held += 1;
          blockedAggregates.add(aggScope);
          runtime.recordOutcome('held');
          await runtime.logDelivery(nowIso, rec.id, 'prepared', heldEntry.attempts, outcome.code);
          broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'prepared' });
          continue;
        }

        if (outcome.outcome === 'receipt') {
          const verified = await verifyRelayReceiptV14({
            receipt: outcome.receipt,
            expectedRelayId: relayId,
            expectedDestination: d.destination,
            expectedDigest: sentDigest,
            storedAtMs: nowMs,
            keyHistory: relayHistories.get(relayId),
            verifier: receiptVerifier,
          });

          if (!verified.ok) {
            if (verified.error.code === 'PLATFORM_OUTBOX_RELAY_FROZEN') {
              frozenRelays.add(relayId);
            }
            const errDetail: OutboxErrorDetail = {
              code: verified.error.code,
              status: verified.error.status,
              retryable: verified.error.retryable,
            };
            if (verified.error.retryable && attemptNum < OUTBOX_MAX_ATTEMPTS) {
              const delay = fullJitterDelay(attemptNum, runtime.random, { baseMs: OUTBOX_BACKOFF_BASE_MS, capMs: OUTBOX_BACKOFF_CAP_MS });
              const retried: OutboxEntry = {
                ...inFlight.data,
                state: 'prepared',
                nextAttemptAt: new Date(nowMs + delay).toISOString(),
                lastError: errDetail,
                updatedAt: nowIso,
              };
              const s = saveEntry(inFlight, retried);
              if (!s.ok) return s;
              blockedAggregates.add(aggScope);
              runtime.recordOutcome('retry');
              await runtime.logDelivery(nowIso, rec.id, 'prepared', attemptNum, verified.error.code);
            } else {
              const failedEntry: OutboxEntry = {
                ...inFlight.data,
                state: 'failed',
                failureReason: verified.error.retryable ? 'retry_exhausted' : 'rejected',
                lastError: errDetail,
                updatedAt: nowIso,
              };
              const s = saveEntry(inFlight, failedEntry);
              if (!s.ok) return s;
              failed += 1;
              blockedAggregates.add(aggScope);
              runtime.recordOutcome('failed');
              await runtime.logDelivery(nowIso, rec.id, 'failed', attemptNum, verified.error.code);
            }
            continue;
          }

          const createdMs = Date.parse(d.createdAt);
          const maxExpiresAt = new Date(Math.min(nowMs + OUTBOX_MAX_LIFETIME_MS, createdMs + OUTBOX_MAX_LIFETIME_MS)).toISOString();
          if (d.acknowledger === 'counterparty') {
            const acked: OutboxEntry = {
              ...inFlight.data,
              state: 'transport_acknowledged',
              relayReceipt: outcome.receipt,
              transportAcknowledgedAt: nowIso,
              expiresAt: maxExpiresAt,
              updatedAt: nowIso,
            };
            const s = saveEntry(inFlight, acked);
            if (!s.ok) return s;
            sent += 1;
            transportAcknowledged += 1;
            runtime.recordOutcome('transport_acknowledged');
            await runtime.logDelivery(nowIso, rec.id, 'transport_acknowledged', attemptNum);
            broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'transport_acknowledged' });
          } else {
            const done: OutboxEntry = {
              ...inFlight.data,
              state: 'completed',
              relayReceipt: outcome.receipt,
              transportAcknowledgedAt: nowIso,
              expiresAt: new Date(createdMs + OUTBOX_MAX_LIFETIME_MS).toISOString(),
              updatedAt: nowIso,
            };
            const s = saveEntry(inFlight, done);
            if (!s.ok) return s;
            sent += 1;
            completed += 1;
            runtime.recordOutcome('completed');
            runtime.recordAge(nowMs - createdMs);
            await runtime.logDelivery(nowIso, rec.id, 'completed', attemptNum);
            broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'completed' });
          }
          continue;
        }

        if (outcome.outcome === 'conflict') {
          const conflicted: OutboxEntry = {
            ...inFlight.data,
            state: 'conflict',
            lastError: {
              code: outcome.code,
              status: outcome.status ?? 409,
              retryable: false,
              ...(outcome.currentRevision !== undefined ? { currentRevision: outcome.currentRevision } : {}),
            },
            updatedAt: nowIso,
          };
          const s = saveEntry(inFlight, conflicted);
          if (!s.ok) return s;
          conflict += 1;
          blockedAggregates.add(aggScope);
          runtime.recordOutcome('conflict');
          await runtime.logDelivery(nowIso, rec.id, 'conflict', attemptNum, outcome.code);
          broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'conflict' });
          continue;
        }

        if (outcome.outcome === 'relay_rejected') {
          const rejected: OutboxEntry = {
            ...inFlight.data,
            state: 'failed',
            failureReason: 'relay_rejected',
            lastError: {
              code: outcome.code,
              status: outcome.status ?? 403,
              retryable: false,
              ...(outcome.reasonCid !== undefined ? { reasonCid: outcome.reasonCid } : {}),
              ...(outcome.messageKey !== undefined ? { messageKey: outcome.messageKey } : {}),
            },
            updatedAt: nowIso,
          };
          const s = saveEntry(inFlight, rejected);
          if (!s.ok) return s;
          failed += 1;
          blockedAggregates.add(aggScope);
          runtime.recordOutcome('relay_rejected');
          await runtime.logDelivery(nowIso, rec.id, 'failed', attemptNum, outcome.code);
          broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'failed' });
          continue;
        }

        // outcome === 'error': classify solely by CTR-ERR-001 code/status/retryable.
        const errDetail: OutboxErrorDetail = {
          code: outcome.code,
          status: outcome.status,
          retryable: outcome.retryable,
          ...(outcome.fields ? { fields: [...outcome.fields] } : {}),
          ...(outcome.messageKey !== undefined ? { messageKey: outcome.messageKey } : {}),
        };

        if (outcome.code === 'CONFLICT_REVISION' || outcome.code === 'CONFLICT_STATE') {
          const conflicted: OutboxEntry = {
            ...inFlight.data,
            state: 'conflict',
            lastError: errDetail,
            updatedAt: nowIso,
          };
          const s = saveEntry(inFlight, conflicted);
          if (!s.ok) return s;
          conflict += 1;
          blockedAggregates.add(aggScope);
          runtime.recordOutcome('conflict');
          await runtime.logDelivery(nowIso, rec.id, 'conflict', attemptNum, outcome.code);
          continue;
        }

        if (outcome.code === 'FORBIDDEN' || outcome.code === 'BLOCKED_PARTY') {
          const rejected: OutboxEntry = {
            ...inFlight.data,
            state: 'failed',
            failureReason: 'relay_rejected',
            lastError: errDetail,
            updatedAt: nowIso,
          };
          const s = saveEntry(inFlight, rejected);
          if (!s.ok) return s;
          failed += 1;
          blockedAggregates.add(aggScope);
          runtime.recordOutcome('relay_rejected');
          await runtime.logDelivery(nowIso, rec.id, 'failed', attemptNum, outcome.code);
          continue;
        }

        if (outcome.retryable && attemptNum < OUTBOX_MAX_ATTEMPTS) {
          const baseDelay = fullJitterDelay(attemptNum, runtime.random, { baseMs: OUTBOX_BACKOFF_BASE_MS, capMs: OUTBOX_BACKOFF_CAP_MS });
          const delay = Math.max(baseDelay, outcome.retryAfterMs ?? 0);
          const retried: OutboxEntry = {
            ...inFlight.data,
            state: 'prepared',
            nextAttemptAt: new Date(nowMs + delay).toISOString(),
            lastError: errDetail,
            updatedAt: nowIso,
          };
          const s = saveEntry(inFlight, retried);
          if (!s.ok) return s;
          blockedAggregates.add(aggScope);
          runtime.recordOutcome('retry');
          await runtime.logDelivery(nowIso, rec.id, 'prepared', attemptNum, outcome.code);
          continue;
        }

        const failedEntry: OutboxEntry = {
          ...inFlight.data,
          state: 'failed',
          failureReason: outcome.retryable ? 'retry_exhausted' : 'rejected',
          lastError: errDetail,
          updatedAt: nowIso,
        };
        const s = saveEntry(inFlight, failedEntry);
        if (!s.ok) return s;
        failed += 1;
        blockedAggregates.add(aggScope);
        runtime.recordOutcome('failed');
        await runtime.logDelivery(nowIso, rec.id, 'failed', attemptNum, outcome.code);
        broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'failed' });
      }

      let pending = 0;
      let peerAccepted = 0;
      for (const rec of updatedMap.values()) {
        if ((rec.data.state === 'prepared' && rec.data.heldReason === undefined) || rec.data.state === 'sending') {
          pending += 1;
        } else if (rec.data.state === 'peer_accepted') {
          peerAccepted += 1;
        }
      }

      return ok({
        sent,
        transportAcknowledged,
        completed,
        peerAccepted,
        pending,
        held,
        conflict,
        failed,
        frozenRelays: [...frozenRelays].sort(),
      });
    };

    if (webLock) {
      const locked = await webLock.withLock(OUTBOX_LOCK_NAME, runDelivery);
      if (!locked.acquired) {
        return ok({
          sent: 0,
          transportAcknowledged: 0,
          completed: 0,
          peerAccepted: 0,
          pending: 0,
          held: 0,
          conflict: 0,
          failed: 0,
          frozenRelays: [],
        });
      }
      return locked.value;
    }

    // Fallback local vault lease (30 s TTL, holder is non-DID process label per IDM-3/IDM-8).
    const lease = ctx.tx.leases.acquire(OUTBOX_LOCK_NAME, 'outbox-replay-runner', 30_000);
    if (!lease.ok) {
      return ok({
        sent: 0,
        transportAcknowledged: 0,
        completed: 0,
        peerAccepted: 0,
        pending: 0,
        held: 0,
        conflict: 0,
        failed: 0,
        frozenRelays: [],
      });
    }
    try {
      return await runDelivery();
    } finally {
      ctx.tx.leases.release(OUTBOX_LOCK_NAME, 'outbox-replay-runner');
    }
  },
});

export const exportDirectOutboxCommand = defineCommand({
  name: 'platform.outbox.export_direct',
  module: OUTBOX_MODULE_ID,
  capability: CAP_OUTBOX_EXPORT_DIRECT,
  input: exportDirectOutboxInput,
  output: exportDirectOutboxOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  async handler(ctx, input) {
    const principalRes = requirePrincipal(ctx.actor);
    if (!principalRes.ok) return principalRes;
    const principal = principalRes.value;

    const repo = ctx.tx.repo(outboxEntryRepo);
    const rec = repo.get(input.entryId);
    if (!rec || rec.data.principal !== principal) return err(appError('NOT_FOUND'));

    if (!isDirectDestination(rec.data.destination)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'entryId', code: 'NOT_DIRECT_DESTINATION' }] }));
    }
    if (ctx.clock.now() >= Date.parse(rec.data.expiresAt)) {
      return err(appError('EXPIRED'));
    }

    const step = outboxEntryMachine.next(rec.data.state, 'export_direct');
    if (!step.ok) return step;

    const nowIso = ctx.clock.iso();
    const transferBundle = {
      schema: 'classrup.platform.direct_transfer/v1',
      entryId: rec.id,
      destination: rec.data.destination,
      cid: rec.data.cid,
      ...(rec.data.statementSchema !== undefined ? { statementSchema: rec.data.statementSchema } : {}),
      payload: rec.data.payload,
      exportedAt: nowIso,
    };
    const encoded = bytesToBase64url(textEncoder.encode(canonicalJson(transferBundle)));

    const updated: OutboxEntry = {
      ...rec.data,
      state: 'prepared',
      exportedAt: nowIso,
      updatedAt: nowIso,
    };
    const saved = repo.put(rec.id, updated, { expectedRevision: rec.revision });
    if (!saved.ok) return saved;

    if (input.format === 'qr') {
      const frames: string[] = [];
      for (let i = 0; i < encoded.length; i += QR_FRAME_CHARS) {
        frames.push(encoded.slice(i, i + QR_FRAME_CHARS));
      }
      return ok({
        entryId: rec.id,
        state: 'prepared' as const,
        exportedAt: nowIso,
        bytes: encoded,
        frames,
      });
    }

    return ok({
      entryId: rec.id,
      state: 'prepared' as const,
      exportedAt: nowIso,
      bytes: encoded,
    });
  },
});

export const recordPeerAckOutboxCommand = defineCommand({
  name: 'platform.outbox.record_peer_ack',
  module: OUTBOX_MODULE_ID,
  capability: CAP_OUTBOX_RECORD_PEER_ACK,
  input: recordPeerAckOutboxInput,
  output: recordPeerAckOutboxOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  async handler(ctx, input) {
    const principalRes = requirePrincipal(ctx.actor);
    if (!principalRes.ok) return principalRes;
    const principal = principalRes.value;

    const repo = ctx.tx.repo(outboxEntryRepo);
    const rec = repo.get(input.entryId);
    if (!rec || rec.data.principal !== principal) return err(appError('NOT_FOUND'));

    const d = rec.data;

    // V09: acknowledger must be counterparty, signer must be recipientDid, keyStatus active, ack covers entry.cid.
    if (d.acknowledger !== 'counterparty') {
      return err(outboxErrors.make('PLATFORM_OUTBOX_ACK_MISMATCH', { params: { reason: 'no_counterparty_acknowledger' } }));
    }
    if (!d.recipientDid || input.verification.signerDid !== d.recipientDid) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_ACK_MISMATCH', { params: { reason: 'signer_mismatch' } }));
    }
    if (input.verification.keyStatus !== 'active') {
      return err(outboxErrors.make('PLATFORM_OUTBOX_ACK_MISMATCH', { params: { reason: 'key_not_active' } }));
    }

    const ackStore = ctx.ports[OUTBOX_PORTS.ackStore] as AckStorePort | undefined;
    const coveredCid = input.coveredCid ?? (ackStore ? await ackStore.getCoveredCid(input.ackCid) : undefined);
    if (coveredCid !== undefined && coveredCid !== d.cid) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_ACK_MISMATCH', { params: { reason: 'cid_mismatch', expectedCid: d.cid, gotCid: coveredCid } }));
    }

    // Idempotent replay when already peer_accepted with the same ackCid.
    if (d.state === 'peer_accepted') {
      if (d.peerAckCid === input.ackCid) {
        return ok({ entryId: rec.id, state: 'peer_accepted' as const });
      }
      return err(appError('CONFLICT_STATE', { params: { state: d.state } }));
    }

    const step = outboxEntryMachine.next(d.state, 'peer_ack');
    if (!step.ok) return step;

    const nowIso = ctx.clock.iso();
    const updated: OutboxEntry = {
      ...d,
      state: 'peer_accepted',
      peerAckCid: input.ackCid,
      peerAcceptedAt: nowIso,
      updatedAt: nowIso,
    };
    const saved = repo.put(rec.id, updated, { expectedRevision: rec.revision });
    if (!saved.ok) return saved;

    const runtime = outboxRuntimeFromPorts(ctx.ports);
    runtime.recordOutcome('peer_accepted');
    runtime.recordAge(ctx.clock.now() - Date.parse(d.createdAt));

    const broadcast = ctx.ports[OUTBOX_PORTS.broadcast] as OutboxBroadcastPort | undefined;
    broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'peer_accepted' });

    return ok({ entryId: rec.id, state: 'peer_accepted' as const });
  },
});

export const resolveOutboxCommand = defineCommand({
  name: 'platform.outbox.resolve',
  module: OUTBOX_MODULE_ID,
  capability: CAP_OUTBOX_RESOLVE,
  input: resolveOutboxInput,
  output: resolveOutboxOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  async handler(ctx, input) {
    const principalRes = requirePrincipal(ctx.actor);
    if (!principalRes.ok) return principalRes;
    const principal = principalRes.value;

    const repo = ctx.tx.repo(outboxEntryRepo);
    const rec = repo.get(input.entryId);
    if (!rec || rec.data.principal !== principal) return err(appError('NOT_FOUND'));

    const d = rec.data;
    const nowMs = ctx.clock.now();
    const nowIso = ctx.clock.iso();
    if (nowMs >= Date.parse(d.expiresAt)) {
      return err(appError('EXPIRED'));
    }

    const runtime = outboxRuntimeFromPorts(ctx.ports);
    const broadcast = ctx.ports[OUTBOX_PORTS.broadcast] as OutboxBroadcastPort | undefined;

    if (input.resolution === 'retry') {
      const step = outboxEntryMachine.next(d.state, 'retry');
      if (!step.ok) return step;
      // Retry resets attempts and nextAttemptAt, but preserves firstAttemptAt so V13 (23 h rule) still applies!
      const retried: OutboxEntry = {
        ...withoutKeys(d, ['failureReason', 'lastError', 'heldReason']),
        state: 'prepared',
        attempts: 0,
        nextAttemptAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = repo.put(rec.id, retried, { expectedRevision: rec.revision });
      if (!saved.ok) return saved;
      broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'prepared' });
      return ok({ entryId: rec.id, state: 'prepared' as const });
    }

    if (input.resolution === 'rebase') {
      if (d.state !== 'conflict') {
        return err(appError('CONFLICT_STATE', { params: { state: d.state, resolution: 'rebase' } }));
      }
      const rebasePort = ctx.ports[OUTBOX_PORTS.rebase] as RebasePort | undefined;
      let nextPayload = input.newPayload;
      let nextExpectedRevision = input.newExpectedRevision;
      if (rebasePort) {
        const prepared = await rebasePort.prepareRebase(d);
        if (!prepared.ok) return prepared;
        nextPayload = prepared.value.payload;
        nextExpectedRevision = prepared.value.expectedRevision ?? nextExpectedRevision;
      } else if (nextPayload === undefined) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'newPayload', code: 'REQUIRED' }] }));
      }

      if (input.newCid !== undefined && typeof nextPayload === 'object' && nextPayload !== null && !Array.isArray(nextPayload)) {
        nextPayload = { ...(nextPayload as Record<string, unknown>), cid: input.newCid };
      }

      const enqueued = await enqueueOutboxEntry(
        ctx.tx,
        { tenantId: ctx.tenantId, actor: ctx.actor, clock: ctx.clock, ids: ctx.ids, ports: ctx.ports },
        {
          destination: d.destination,
          ...(d.destinationDescriptor !== undefined ? { destinationDescriptor: d.destinationDescriptor } : {}),
          kind: d.kind,
          payload: nextPayload,
          ...(d.statementSchema !== undefined ? { statementSchema: d.statementSchema } : {}),
          ...(d.recipientDid !== undefined ? { recipientDid: d.recipientDid } : {}),
          ...(d.kind === 'relay_command' ? { idempotencyKey: ctx.ids.next() } : {}),
          ...(nextExpectedRevision !== undefined ? { expectedRevision: nextExpectedRevision } : d.expectedRevision !== undefined ? { expectedRevision: d.expectedRevision } : {}),
          ...(d.resourceId !== undefined ? { resourceId: d.resourceId } : {}),
          aggregateKey: d.aggregateKey,
        },
        { supersedes: { entryId: rec.id, cid: d.cid }, ignoreEntryIdForDedupe: rec.id },
      );
      if (!enqueued.ok) return enqueued;

      const discarded: OutboxEntry = {
        ...d,
        state: 'discarded',
        discardReason: 'superseded',
        supersededBy: enqueued.value.entryId,
        updatedAt: nowIso,
      };
      const saved = repo.put(rec.id, discarded, { expectedRevision: rec.revision });
      if (!saved.ok) return saved;
      broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'discarded' });
      return ok({ entryId: rec.id, state: 'discarded' as const, newEntryId: enqueued.value.entryId });
    }

    // resolution === 'reroute'
    if (d.state !== 'prepared' && d.state !== 'conflict' && d.state !== 'failed') {
      return err(appError('CONFLICT_STATE', { params: { state: d.state, resolution: 'reroute' } }));
    }

    const nextDescriptor = input.newDescriptor;
    const nextDestination = input.newDestination ?? (nextDescriptor ? canonicalDestinationForDescriptor(nextDescriptor) : undefined);
    if (!nextDestination) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'newDestination', code: 'REQUIRED' }] }));
    }

    // Create a replacement entry with the SAME payload and cid, new id/seq/destination, re-validated by V04/V05/V10/V11/V17.
    const enqueued = await enqueueOutboxEntry(
      ctx.tx,
      { tenantId: ctx.tenantId, actor: ctx.actor, clock: ctx.clock, ids: ctx.ids, ports: ctx.ports },
      {
        destination: nextDestination,
        ...(nextDescriptor !== undefined ? { destinationDescriptor: nextDescriptor } : {}),
        kind: d.kind,
        payload: d.payload,
        ...(d.statementSchema !== undefined ? { statementSchema: d.statementSchema } : {}),
        ...(nextDescriptor?.kind === 'recipient_mailbox'
          ? { recipientDid: nextDescriptor.recipientDid }
          : d.recipientDid !== undefined ? { recipientDid: d.recipientDid } : {}),
        ...(d.kind === 'relay_command' ? { idempotencyKey: ctx.ids.next() } : {}),
        ...(d.expectedRevision !== undefined ? { expectedRevision: d.expectedRevision } : {}),
        ...(d.resourceId !== undefined ? { resourceId: d.resourceId } : {}),
        aggregateKey: d.aggregateKey,
      },
      { supersedes: { entryId: rec.id, cid: d.cid }, ignoreEntryIdForDedupe: rec.id },
    );
    if (!enqueued.ok) return enqueued;

    const discarded: OutboxEntry = {
      ...d,
      state: 'discarded',
      discardReason: 'rerouted',
      supersededBy: enqueued.value.entryId,
      updatedAt: nowIso,
    };
    const saved = repo.put(rec.id, discarded, { expectedRevision: rec.revision });
    if (!saved.ok) return saved;

    runtime.recordOutcome('rerouted');
    broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'discarded' });
    return ok({ entryId: rec.id, state: 'discarded' as const, newEntryId: enqueued.value.entryId });
  },
});

export const discardOutboxCommand = defineCommand({
  name: 'platform.outbox.discard',
  module: OUTBOX_MODULE_ID,
  capability: CAP_OUTBOX_DISCARD,
  input: discardOutboxInput,
  output: discardOutboxOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  async handler(ctx, input) {
    const principalRes = requirePrincipal(ctx.actor);
    if (!principalRes.ok) return principalRes;
    const principal = principalRes.value;

    const repo = ctx.tx.repo(outboxEntryRepo);
    const rec = repo.get(input.entryId);
    if (!rec || rec.data.principal !== principal) return err(appError('NOT_FOUND'));

    if (rec.data.state === 'discarded') {
      return ok({ entryId: rec.id, state: 'discarded' as const });
    }

    const step = outboxEntryMachine.next(rec.data.state, 'discard');
    if (!step.ok) return step;

    const updated: OutboxEntry = {
      ...rec.data,
      state: 'discarded',
      discardReason: 'user',
      updatedAt: ctx.clock.iso(),
    };
    const saved = repo.put(rec.id, updated, { expectedRevision: rec.revision });
    if (!saved.ok) return saved;

    const broadcast = ctx.ports[OUTBOX_PORTS.broadcast] as OutboxBroadcastPort | undefined;
    broadcast?.post({ type: 'outbox.updated', entryId: rec.id, state: 'discarded' });
    return ok({ entryId: rec.id, state: 'discarded' as const });
  },
});

export const requestPersistenceCommand = defineCommand({
  name: 'platform.storage.request_persistence',
  module: OUTBOX_MODULE_ID,
  capability: CAP_STORAGE_REQUEST_PERSISTENCE,
  input: requestPersistenceInput,
  output: requestPersistenceOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  async handler(ctx) {
    const principalRes = requirePrincipal(ctx.actor);
    if (!principalRes.ok) return principalRes;

    const port = ctx.ports[OUTBOX_PORTS.storagePersistence] as StoragePersistencePort | undefined;
    if (port) {
      try {
        const persisted = await port.persist();
        return ok({ persisted });
      } catch {
        return err(outboxErrors.make('PLATFORM_OUTBOX_STORAGE_UNAVAILABLE'));
      }
    }

    const nav = globalThis.navigator as { storage?: { persist?: () => Promise<boolean> } } | undefined;
    if (nav?.storage?.persist) {
      try {
        const persisted = await nav.storage.persist();
        return ok({ persisted });
      } catch {
        return err(outboxErrors.make('PLATFORM_OUTBOX_STORAGE_UNAVAILABLE'));
      }
    }
    return ok({ persisted: false });
  },
});

export const recordExportCommand = defineCommand({
  name: 'platform.storage.record_export',
  module: OUTBOX_MODULE_ID,
  capability: CAP_STORAGE_RECORD_EXPORT,
  input: recordExportInput,
  output: recordExportOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  async handler(ctx, input) {
    const principalRes = requirePrincipal(ctx.actor);
    if (!principalRes.ok) return principalRes;

    const saved = writeOutboxMeta(ctx.tx, ctx.clock, OUTBOX_META_KEYS.lastExportAt, {
      exportedAt: input.exportedAt,
      digest: input.sha256,
    });
    if (!saved.ok) return saved;
    return ok({ lastExportAt: input.exportedAt });
  },
});

// ------------------------------------------------------------------ Queries (3)

export const listOutboxQuery = defineQuery({
  name: 'platform.outbox.list',
  module: OUTBOX_MODULE_ID,
  capability: CAP_OUTBOX_READ,
  input: listOutboxInput,
  output: listOutboxOutput,
  surface: 'vault',
  auth: 'required',
  async handler(ctx, input) {
    const principalRes = requirePrincipal(ctx.actor);
    if (!principalRes.ok) return principalRes;
    const principal = principalRes.value;

    const allRes = collectAllOutboxEntries(ctx.tx);
    if (!allRes.ok) return allRes;

    const nowMs = ctx.clock.now();
    const items: OutboxEntry[] = [];
    for (const rec of allRes.value) {
      const d = rec.data;
      if (d.principal !== principal) continue;
      if (input.destination !== undefined && d.destination !== input.destination) continue;
      if (input.state === 'unsent' && d.state !== 'prepared' && d.state !== 'sending') continue;
      if (input.state === 'conflict' && d.state !== 'conflict') continue;
      if (input.state === 'failed' && d.state !== 'failed') continue;

      const expiredNow = d.state === 'expired' || nowMs >= Date.parse(d.expiresAt);
      items.push(expiredNow ? { ...d, payload: null, payloadBytes: 0 } : d);
      if (items.length >= input.limit) break;
    }

    return ok({ items });
  },
});

export const countByStateOutboxQuery = defineQuery({
  name: 'platform.outbox.count_by_state',
  module: OUTBOX_MODULE_ID,
  capability: CAP_OUTBOX_READ,
  input: countByStateOutboxInput,
  output: countByStateOutboxOutput,
  surface: 'vault',
  auth: 'required',
  async handler(ctx, input) {
    const principalRes = requirePrincipal(ctx.actor);
    if (!principalRes.ok) return principalRes;
    const principal = principalRes.value;

    const allRes = collectAllOutboxEntries(ctx.tx);
    if (!allRes.ok) return allRes;

    const nowMs = ctx.clock.now();
    let prepared = 0;
    let held = 0;
    let sending = 0;
    let transportAcknowledged = 0;
    let completed = 0;
    let peerAccepted = 0;
    let conflict = 0;
    let failed = 0;
    let expiredUnsent = 0;
    let expiredUnconfirmed = 0;
    let expiringWithin24h = 0;

    for (const rec of allRes.value) {
      const d = rec.data;
      if (d.principal !== principal) continue;
      if (input.aggregateKey !== undefined && d.aggregateKey !== input.aggregateKey) continue;

      const expMs = Date.parse(d.expiresAt);
      const isUnsentState = d.state === 'prepared' || d.state === 'sending' || d.state === 'conflict' || d.state === 'failed';
      if (isUnsentState && expMs > nowMs && expMs - nowMs <= OUTBOX_EXPIRY_WARNING_WINDOW_MS) {
        expiringWithin24h += 1;
      }

      switch (d.state) {
        case 'prepared':
          if (d.heldReason !== undefined) held += 1;
          else prepared += 1;
          break;
        case 'sending':
          sending += 1;
          break;
        case 'transport_acknowledged':
          transportAcknowledged += 1;
          break;
        case 'completed':
          completed += 1;
          break;
        case 'peer_accepted':
          peerAccepted += 1;
          break;
        case 'conflict':
          conflict += 1;
          break;
        case 'failed':
          failed += 1;
          break;
        case 'expired':
          if (d.expiredOutcome === 'unconfirmed') expiredUnconfirmed += 1;
          else expiredUnsent += 1;
          break;
        case 'discarded':
          break;
      }
    }

    return ok({
      prepared,
      held,
      sending,
      transportAcknowledged,
      completed,
      peerAccepted,
      conflict,
      failed,
      expiredUnsent,
      expiredUnconfirmed,
      expiringWithin24h,
    });
  },
});

export const getStorageStatusQuery = defineQuery({
  name: 'platform.storage.get_status',
  module: OUTBOX_MODULE_ID,
  capability: CAP_STORAGE_READ_STATUS,
  input: getStorageStatusInput,
  output: getStorageStatusOutput,
  surface: 'vault',
  auth: 'public',
  async handler(ctx) {
    const port = ctx.ports[OUTBOX_PORTS.storagePersistence] as StoragePersistencePort | undefined;
    let persisted = false;
    let usageBytes = 0;
    let quotaBytes = 0;
    let expectedMarker: string | undefined;

    if (port) {
      try {
        persisted = await port.persisted();
        const est = await port.estimate();
        usageBytes = Math.max(0, Math.floor(est.usage));
        quotaBytes = Math.max(0, Math.floor(est.quota));
        expectedMarker = port.expectedMarker ? await port.expectedMarker() : undefined;
      } catch {
        persisted = false;
      }
    } else {
      const nav = globalThis.navigator as { storage?: { persisted?: () => Promise<boolean>; estimate?: () => Promise<{ usage?: number; quota?: number }> } } | undefined;
      try {
        if (nav?.storage?.persisted) persisted = await nav.storage.persisted();
        if (nav?.storage?.estimate) {
          const est = await nav.storage.estimate();
          usageBytes = Math.max(0, Math.floor(est.usage ?? 0));
          quotaBytes = Math.max(0, Math.floor(est.quota ?? 0));
        }
      } catch {
        persisted = false;
      }
    }

    const usageRatio = quotaBytes > 0 ? usageBytes / quotaBytes : 0;
    const exportMeta = readOutboxMeta(ctx.tx, OUTBOX_META_KEYS.lastExportAt)?.data.value;
    const lastExportAt = typeof exportMeta === 'string'
      ? exportMeta
      : (typeof exportMeta === 'object' && exportMeta !== null && typeof (exportMeta as Record<string, unknown>)['exportedAt'] === 'string'
        ? (exportMeta as Record<string, unknown>)['exportedAt'] as string
        : undefined);

    const exportOverdueThresholdDays = persisted
      ? STORAGE_EXPORT_OVERDUE_PERSISTED_DAYS
      : STORAGE_EXPORT_OVERDUE_UNPERSISTED_DAYS;

    const exportAgeDays = lastExportAt !== undefined
      ? Math.max(0, (ctx.clock.now() - Date.parse(lastExportAt)) / DAY_MS)
      : undefined;
    const exportOverdue = exportAgeDays !== undefined && exportAgeDays > exportOverdueThresholdDays;
    const evictionRisk = !persisted || usageRatio > STORAGE_EVICTION_USAGE_THRESHOLD;

    const storedMarker = readOutboxMeta(ctx.tx, OUTBOX_META_KEYS.storageMarker)?.data.value;
    const markerOk = expectedMarker !== undefined
      ? typeof storedMarker === 'string' && storedMarker === expectedMarker
      : typeof storedMarker === 'string' && storedMarker.length > 0;

    return ok({
      persisted,
      usageBytes,
      quotaBytes,
      usageRatio,
      ...(lastExportAt !== undefined ? { lastExportAt } : {}),
      ...(exportAgeDays !== undefined ? { exportAgeDays } : {}),
      exportOverdueThresholdDays: exportOverdueThresholdDays as 7 | 30,
      exportOverdue,
      evictionRisk,
      markerOk,
    });
  },
});

// ------------------------------------------------------------------ Subscriber (1)

export const onOutboxDeletionCompletedSubscriber = defineSubscriber({
  name: 'platform.offline_deletion_completed',
  module: OUTBOX_MODULE_ID,
  events: [outboxDeletionCompletedView],
  handler(ctx, env) {
    const targetDid = env.payload.did;
    const allRes = collectAllOutboxEntries(ctx.tx);
    if (!allRes.ok) return allRes;

    const entryRepo = ctx.tx.repo(outboxEntryRepo);
    for (const rec of allRes.value) {
      if (targetDid !== undefined && rec.data.principal !== targetDid) continue;
      const rem = entryRepo.remove(rec.id, { expectedRevision: rec.revision });
      if (!rem.ok) return rem;
    }

    const metaRepo = ctx.tx.repo(outboxMetaRepo);
    const metaPage = metaRepo.query({ limit: 500 });
    if (!metaPage.ok) return metaPage;
    for (const m of metaPage.value.items) {
      const rem = metaRepo.remove(m.id, { expectedRevision: m.revision });
      if (!rem.ok) return rem;
    }

    return ok(undefined);
  },
});

export const outboxCommands = [
  enqueueOutboxCommand,
  deliverOutboxCommand,
  exportDirectOutboxCommand,
  recordPeerAckOutboxCommand,
  resolveOutboxCommand,
  discardOutboxCommand,
  requestPersistenceCommand,
  recordExportCommand,
] as const;

export const outboxQueries = [
  listOutboxQuery,
  countByStateOutboxQuery,
  getStorageStatusQuery,
] as const;

export const outboxSubscribers = [
  onOutboxDeletionCompletedSubscriber,
] as const;

export const outboxDefinitions = [
  ...outboxCommands,
  ...outboxQueries,
  ...outboxSubscribers,
] as const;
