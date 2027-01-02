// Outbound relay-to-relay push sync dispatcher: drains `relay_outbound_queue` in bounded batches signed with
// RFC 9421 (`signRequest` via `prepareSignedBatch`), with IDM-4 exponential backoff and per-peer circuit breaker.
import {
  DELIVERY_MAX_BATCH_ENVELOPES,
  computeDeliveryBackoff,
  evaluateCircuit,
  initialCircuitState,
  prepareSignedBatch,
  recordCircuitFailure,
  recordCircuitSuccess,
  type CircuitBreakerState,
  type ProtocolEnvelope,
  type RelayPeer,
} from '@classrup/federation';
import { createUuidV7Generator, noopLogger, type Clock, type Logger } from '@classrup/kernel';
import type { RelayConfig } from './config.ts';
import type { RelayDatabase, RelayOutboundRow } from './store.ts';

export interface OutboundSyncSummary {
  readonly peersAttempted: number;
  readonly batchesSent: number;
  readonly delivered: number;
  readonly retried: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface OutboundSyncDispatcher {
  syncAll(): Promise<OutboundSyncSummary>;
}

export interface OutboundSyncDispatcherOptions {
  readonly db: RelayDatabase;
  readonly config: RelayConfig;
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly fetchImpl?: typeof fetch;
  readonly random?: () => number;
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 5_000;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs > 0) return Math.min(3_600_000, Math.ceil(secs * 1000));
  return 5_000;
}

export function createOutboundSyncDispatcher(options: OutboundSyncDispatcherOptions): OutboundSyncDispatcher {
  const { db, config, clock } = options;
  const log = options.logger ?? noopLogger;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const random = options.random ?? Math.random;
  const ids = createUuidV7Generator({ now: () => clock.now() });
  const batchLimit = Math.min(DELIVERY_MAX_BATCH_ENVELOPES, config.outboundBatchSize ?? DELIVERY_MAX_BATCH_ENVELOPES);
  const blockedRelays = new Set(config.blocklist.relayIds);
  const circuits = new Map<string, CircuitBreakerState>();

  /** Unique peers that have an outbound `inboxUri` configured. */
  function configuredOutboundPeers(): RelayPeer[] {
    const byRelay = new Map<string, RelayPeer>();
    for (const peer of Object.values(config.peers)) {
      if (!peer.inboxUri || blockedRelays.has(peer.relayId)) continue;
      if (!byRelay.has(peer.relayId)) byRelay.set(peer.relayId, peer);
    }
    return [...byRelay.values()];
  }

  async function syncPeer(peer: RelayPeer): Promise<Omit<OutboundSyncSummary, 'peersAttempted'>> {
    const targetUri = peer.inboxUri!;
    const signingKey = config.signingKey;
    if (!signingKey) return { batchesSent: 0, delivered: 0, retried: 0, failed: 0, skipped: 1 };

    const nowMs = clock.now();
    const currentCircuit = circuits.get(peer.relayId) ?? initialCircuitState(peer.relayId);
    const check = evaluateCircuit(currentCircuit, nowMs);
    if (!check.allowed) {
      return { batchesSent: 0, delivered: 0, retried: 0, failed: 0, skipped: 1 };
    }
    let circuit = check.state;
    circuits.set(peer.relayId, circuit);

    const due = await db.outbox.listDueOutbound(peer.relayId, nowMs, batchLimit);
    if (due.length === 0) return { batchesSent: 0, delivered: 0, retried: 0, failed: 0, skipped: 0 };

    const activeRows: RelayOutboundRow[] = [];
    const envelopes: ProtocolEnvelope[] = [];
    let cancelled = 0;
    for (const row of due) {
      const env = await db.outbox.getEnvelopeByCid(row.cid);
      if (!env) {
        await db.outbox.markCancelled(row.id, nowMs);
        cancelled += 1;
        continue;
      }
      activeRows.push(row);
      envelopes.push(env);
    }

    if (envelopes.length === 0) {
      return { batchesSent: 0, delivered: 0, retried: 0, failed: 0, skipped: cancelled };
    }

    const batchId = ids.next();
    const prepared = prepareSignedBatch({
      batchId,
      envelopes,
      targetUri,
      signingKey: signingKey.privateKey,
      keyId: signingKey.keyId,
      nowMs,
      profile: 'relay',
    });
    if (!prepared.ok) {
      for (const row of activeRows) await db.outbox.markFailed(row.id, row.attempts + 1, prepared.error.code, nowMs);
      return { batchesSent: 0, delivered: 0, retried: 0, failed: activeRows.length, skipped: cancelled };
    }

    let response: Response;
    try {
      response = await fetchFn(targetUri, {
        method: 'POST',
        headers: prepared.value.headers,
        body: prepared.value.body,
      });
    } catch {
      circuit = recordCircuitFailure(circuit, nowMs);
      circuits.set(peer.relayId, circuit);
      let retried = 0;
      let failed = 0;
      for (const row of activeRows) {
        const decision = computeDeliveryBackoff(row.attempts, row.roundsCompleted, random);
        if (decision.exhausted || nowMs + decision.delayMs >= row.expiresAtMs) {
          await db.outbox.markFailed(row.id, decision.nextAttempts, 'UNREACHABLE', nowMs);
          failed += 1;
        } else {
          await db.outbox.markRetry(row.id, decision.nextAttempts, decision.nextRoundsCompleted, nowMs + decision.delayMs, 'UNREACHABLE', nowMs);
          retried += 1;
        }
      }
      log.warn('outbound.unreachable', { relayId: peer.relayId, count: activeRows.length });
      return { batchesSent: 1, delivered: 0, retried, failed, skipped: cancelled };
    }

    if (response.status === 429) {
      // 429 waits for Retry-After without burning an attempt.
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      for (const row of activeRows) {
        await db.outbox.markRetry(row.id, row.attempts, row.roundsCompleted, nowMs + retryAfterMs, 'RATE_LIMITED', nowMs);
      }
      return { batchesSent: 1, delivered: 0, retried: activeRows.length, failed: 0, skipped: cancelled };
    }

    if (!response.ok) {
      const code = `HTTP_${response.status}`;
      const isRetryableHttp = response.status >= 500 || response.status === 408;
      if (isRetryableHttp) {
        circuit = recordCircuitFailure(circuit, nowMs);
        circuits.set(peer.relayId, circuit);
      }
      let retried = 0;
      let failed = 0;
      for (const row of activeRows) {
        if (!isRetryableHttp) {
          await db.outbox.markFailed(row.id, row.attempts + 1, code, nowMs);
          failed += 1;
          continue;
        }
        const decision = computeDeliveryBackoff(row.attempts, row.roundsCompleted, random);
        if (decision.exhausted || nowMs + decision.delayMs >= row.expiresAtMs) {
          await db.outbox.markFailed(row.id, decision.nextAttempts, code, nowMs);
          failed += 1;
        } else {
          await db.outbox.markRetry(row.id, decision.nextAttempts, decision.nextRoundsCompleted, nowMs + decision.delayMs, code, nowMs);
          retried += 1;
        }
      }
      return { batchesSent: 1, delivered: 0, retried, failed, skipped: cancelled };
    }

    circuit = recordCircuitSuccess(circuit);
    circuits.set(peer.relayId, circuit);

    let parsedBody: { results?: { cid?: string; status?: string; code?: string; retryable?: boolean }[] };
    try {
      parsedBody = (await response.json()) as typeof parsedBody;
    } catch {
      parsedBody = {};
    }
    const outcomesByCid = new Map(
      (parsedBody.results ?? [])
        .filter((item): item is { cid: string; status: string; code?: string; retryable?: boolean } => typeof item.cid === 'string' && typeof item.status === 'string')
        .map((item) => [item.cid, item]),
    );

    let delivered = 0;
    let retried = 0;
    let failed = 0;
    for (const row of activeRows) {
      const item = outcomesByCid.get(row.cid);
      if (
        item &&
        (item.status === 'accepted' ||
          item.status === 'duplicate' ||
          item.status === 'buffered' ||
          item.status === 'advisory_recorded' ||
          item.status === 'quarantined')
      ) {
        await db.outbox.markDelivered(row.id, nowMs);
        delivered += 1;
      } else if (!item || item.retryable) {
        const decision = computeDeliveryBackoff(row.attempts, row.roundsCompleted, random);
        const errCode = item?.code ?? 'DEPENDENCY_UNAVAILABLE';
        if (decision.exhausted || nowMs + decision.delayMs >= row.expiresAtMs) {
          await db.outbox.markFailed(row.id, decision.nextAttempts, errCode, nowMs);
          failed += 1;
        } else {
          await db.outbox.markRetry(row.id, decision.nextAttempts, decision.nextRoundsCompleted, nowMs + decision.delayMs, errCode, nowMs);
          retried += 1;
        }
      } else {
        await db.outbox.markFailed(row.id, row.attempts + 1, item.code ?? 'REJECTED', nowMs);
        failed += 1;
      }
    }

    log.info('outbound.batch', { relayId: peer.relayId, delivered, retried, failed });
    return { batchesSent: 1, delivered, retried, failed, skipped: cancelled };
  }

  return {
    async syncAll(): Promise<OutboundSyncSummary> {
      if (config.federationOff || !config.signingKey) {
        return { peersAttempted: 0, batchesSent: 0, delivered: 0, retried: 0, failed: 0, skipped: 0 };
      }
      const peers = configuredOutboundPeers();
      let batchesSent = 0;
      let delivered = 0;
      let retried = 0;
      let failed = 0;
      let skipped = 0;
      for (const peer of peers) {
        const res = await syncPeer(peer);
        batchesSent += res.batchesSent;
        delivered += res.delivered;
        retried += res.retried;
        failed += res.failed;
        skipped += res.skipped;
      }
      return { peersAttempted: peers.length, batchesSent, delivered, retried, failed, skipped };
    },
  };
}
