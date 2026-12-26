// F11.S01.M02 relay inbox (CTR-FED-001 FED-5, FED-10): the one entry point behind `POST /fed/v1/inbox`. It is
// transport agnostic: a server passes the request it received and gets per-envelope outcomes back.
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import { parseStrictJson } from '@classrup/security';
import {
  MAX_PROTOCOL_ENVELOPE_BYTES,
  MAX_PROTOCOL_ENVELOPE_DEPTH,
  NONCE_TTL_SEC,
  computeContentDigest,
  federationSignatureErrors,
  verifyRequest,
  type NonceStore,
  type VerifiableHttpRequest,
} from '../../protocol/signatures/index.ts';
import { GAP_BUFFER_WINDOW_MS } from '../dedup/index.ts';
import { FEDERATION_INBOX_ERRORS } from './errors.ts';
import { ingestItem } from './items.ts';
import type { InboxBatchResult, InboxItemOutcome, RelayInboxDeps, RelayPeer } from './ports.ts';

export const MAX_INBOX_BATCH = 100;
export const MAX_INBOX_BODY_BYTES = MAX_INBOX_BATCH * MAX_PROTOCOL_ENVELOPE_BYTES + 65_536;
const MAX_BATCH_ID_LENGTH = 128;
/** How long stored batch results answer a retry. */
const BATCH_LEDGER_TTL_MS = GAP_BUFFER_WINDOW_MS;
/** An unfinished claim only matters while the nonce is remembered, so it cannot pile up for a day. */
const BATCH_CLAIM_TTL_MS = NONCE_TTL_SEC * 1000;

const invalidBody = (code: string): AppError => appError('VALIDATION_FAILED', { fields: [{ path: 'body', code }] });

function parseBody(body: Uint8Array | string): { batchId: string; envelopes: readonly unknown[] } | null {
  try {
    const text = typeof body === 'string' ? body : new TextDecoder('utf-8', { fatal: true }).decode(body);
    const value = parseStrictJson(text, { maxBytes: MAX_INBOX_BODY_BYTES, maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH + 2 });
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    if (Object.keys(value).sort().join(',') !== 'batchId,envelopes') return null;
    const { batchId, envelopes } = value as { batchId: unknown; envelopes: unknown };
    if (typeof batchId !== 'string' || batchId.length === 0 || batchId.length > MAX_BATCH_ID_LENGTH) return null;
    return Array.isArray(envelopes) ? { batchId, envelopes } : null;
  } catch {
    return null;
  }
}

/**
 * Body: `{"batchId": string, "envelopes": [envelope, ...]}`, signed with the RFC 9421 relay profile and
 * `nonce = batchId`. A request-level `err` means nothing was ingested. Never throws.
 *
 * Retries: the same batch id and body returns the stored results, also after `RATE_LIMITED`. After any other
 * request-level failure send the envelopes under a new batch id; ingest is idempotent per envelope cid.
 */
export async function ingestRelayBatch(
  request: VerifiableHttpRequest,
  deps: RelayInboxDeps,
): Promise<Result<InboxBatchResult, AppError>> {
  try {
    return await ingestBatch(request, deps);
  } catch {
    return err(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'relay_inbox' } }));
  }
}

async function ingestBatch(
  request: VerifiableHttpRequest,
  deps: RelayInboxDeps,
): Promise<Result<InboxBatchResult, AppError>> {
  const body = request?.body;
  if (request?.method !== 'POST' || request.targetUri !== deps.inboxUri || body === undefined) {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }
  const bodyBytes = typeof body === 'string' ? new TextEncoder().encode(body).byteLength : body.byteLength;
  if (bodyBytes > MAX_INBOX_BODY_BYTES) {
    return err(appError('PAYLOAD_TOO_LARGE', { params: { limitBytes: MAX_INBOX_BODY_BYTES } }));
  }

  // The nonce is consumed by the verifier. A seen nonce is let through only far enough to tell a retry of the same
  // batch (stored results or idempotent reprocessing) from a replay, which the ledger check below refuses.
  let peer: RelayPeer | null = null;
  let signedNonce: string | undefined;
  let nonceSeen = false;
  const nonces: NonceStore = {
    async checkAndInsert(keyid, nonce, nowMs, expiresAtMs) {
      signedNonce = nonce;
      nonceSeen = !(await deps.nonces.checkAndInsert(keyid, nonce, nowMs, expiresAtMs ?? nowMs + NONCE_TTL_SEC * 1000));
      return true;
    },
  };
  const nowMs = deps.clock.now();
  const verified = await verifyRequest(
    request,
    async (keyid) => {
      peer = await deps.peers.findByKeyId(keyid);
      return peer ? { publicKey: peer.requestPublicKey, kind: 'peer_relay' } : null;
    },
    nonces,
    nowMs,
    { profile: 'relay' },
  );
  if (!verified.ok) return verified;
  const sender = peer as RelayPeer | null;
  if (!sender) return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  const { relayId } = sender;

  if (deps.federationKilled && (await deps.federationKilled()) !== false) {
    return err(appError('FEATURE_DISABLED', { params: { reason: 'federation_killed' } }));
  }
  if ((await deps.blocklist.isBlocked({ relayId })) !== false) {
    return err(FEDERATION_INBOX_ERRORS.make('FEDERATION_NOT_ACCEPTED'));
  }

  const parsed = parseBody(body);
  if (!parsed) return err(invalidBody('invalid_batch'));
  const { batchId, envelopes } = parsed;
  if (signedNonce !== batchId) {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID', { params: { reason: 'nonce_batch_mismatch' } }));
  }
  if (envelopes.length > MAX_INBOX_BATCH) {
    return err(FEDERATION_INBOX_ERRORS.make('FEDERATION_BATCH_TOO_LARGE', { params: { maxEnvelopes: MAX_INBOX_BATCH } }));
  }
  if (envelopes.length === 0) return err(invalidBody('empty_batch'));

  const bodyDigest = computeContentDigest(body);
  const prior = await deps.store.getBatch(relayId, batchId);
  if (prior ? prior.bodyDigest !== bodyDigest : nonceSeen) {
    return err(FEDERATION_INBOX_ERRORS.make('FEDERATION_BATCH_REPLAYED'));
  }
  if (prior?.results) return ok({ batchId, relayId, replayed: true, results: prior.results });

  // Claimed before the quota check so a sender refused for quota can retry the same batch id later.
  await deps.store.putBatch(relayId, batchId, { bodyDigest, results: null }, nowMs + BATCH_CLAIM_TTL_MS);
  if ((await deps.quotas.consume(relayId, envelopes.length, sender.quota, nowMs)) !== true) {
    return err(appError('RATE_LIMITED', { retryAfterMs: sender.quota.windowMs }));
  }

  const results: InboxItemOutcome[] = [];
  // Sequential and in request order: a chain delivered in one batch connects without buffering.
  for (const [index, envelope] of envelopes.entries()) {
    try {
      results.push({ index, ...(await ingestItem(envelope, sender, deps)) });
    } catch {
      results.push({ index, cid: '', status: 'rejected', code: 'DEPENDENCY_UNAVAILABLE', retryable: true });
    }
  }
  if (!results.some((r) => r.retryable)) {
    await deps.store.putBatch(relayId, batchId, { bodyDigest, results }, nowMs + BATCH_LEDGER_TTL_MS);
  }
  return ok({ batchId, relayId, replayed: false, results });
}
