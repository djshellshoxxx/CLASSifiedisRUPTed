/**
 * Client for the relay inbox (`POST /fed/v1/inbox`): sends a batch made by `buildRelayBatch`
 * and turns the reply into a typed result. No dependencies; never throws.
 *
 * Retries repeat the same signed bytes, so the batch id stays the same. The relay answers a
 * repeated batch with its stored results (`replayed: true`) or applies it again per envelope
 * without duplicating anything, and refuses it with 409 when it cannot tell, so a repeat is
 * never applied twice.
 */

const STATUSES = new Set([
  'accepted',
  'buffered',
  'duplicate',
  'advisory_recorded',
  'quarantined',
  'rejected',
]);
/** Gateway answers: the reply was lost or the request never reached the relay. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);
const STALE_SIGNATURE_REASONS = new Set(['created_window', 'expired']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function failure(kind, resend, message, extra = {}) {
  return {
    ok: false,
    error: { kind, resend, message, status: null, code: null, retryAfterMs: null, ...extra },
  };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function retryAfterMs(response, body) {
  if (isObject(body) && Number.isFinite(body.retryAfterMs)) return Math.max(0, body.retryAfterMs);
  const header = response.headers.get('retry-after');
  if (header === null || header.trim() === '') return null;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

/** What the caller may do after a problem+json reply (see the relay inbox retry rule). */
function resendAfter(problem) {
  const { code, params } = problem;
  if (code === 'RATE_LIMITED') return 'same_batch';
  if (code === 'DEPENDENCY_UNAVAILABLE' && params?.dependency === 'relay_draining') return 'same_batch';
  if (code === 'FEDERATION_BATCH_REPLAYED') return 'new_batch';
  if (code === 'FEDERATION_REQUEST_SIGNATURE_INVALID') {
    return STALE_SIGNATURE_REASONS.has(params?.reason) ? 'new_batch' : 'never';
  }
  return problem.retryable === true ? 'new_batch' : 'never';
}

function isBatchReply(body, batchId, count) {
  if (
    !isObject(body) ||
    body.batchId !== batchId ||
    typeof body.relayId !== 'string' ||
    typeof body.replayed !== 'boolean' ||
    !Array.isArray(body.results) ||
    body.results.length !== count
  ) {
    return false;
  }
  const seen = new Set();
  for (const r of body.results) {
    if (
      !isObject(r) ||
      !Number.isInteger(r.index) ||
      r.index < 0 ||
      r.index >= count ||
      seen.has(r.index) ||
      typeof r.cid !== 'string' ||
      !STATUSES.has(r.status)
    ) {
      return false;
    }
    seen.add(r.index);
  }
  return true;
}

function classify(response, text, batchId, count) {
  const { status } = response;
  const body = parseJson(text);
  if (status === 200 && isBatchReply(body, batchId, count)) return { ok: true, value: body };

  const type = response.headers.get('content-type') ?? '';
  if (type.includes('application/problem+json') && isObject(body) && typeof body.code === 'string') {
    return failure('problem', resendAfter(body), `relay refused the batch: ${body.code}`, {
      status,
      code: body.code,
      retryAfterMs: retryAfterMs(response, body),
      problem: body,
    });
  }

  let resend = 'never';
  if (GATEWAY_STATUSES.has(status) || status === 429) resend = 'same_batch';
  else if (status >= 500) resend = 'new_batch';
  return failure('unexpected_response', resend, `unexpected response with HTTP status ${status}`, {
    status,
    retryAfterMs: retryAfterMs(response, body),
  });
}

async function attempt(url, init, { doFetch, timeoutMs, signal, batchId, count }) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const response = await doFetch(url, { ...init, signal: controller.signal });
    return classify(response, await response.text(), batchId, count);
  } catch (error) {
    if (signal?.aborted) return failure('aborted', 'same_batch', 'the send was aborted');
    if (timedOut) return failure('timeout', 'same_batch', `no reply within ${timeoutMs} ms`);
    return failure('network', 'same_batch', error instanceof Error ? error.message : 'the request failed');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function pause(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * @param {string | URL} url Where to POST. The batch must have been signed for the relay's
 *   configured `inboxUri`, which may differ from this address behind a proxy.
 * @param {{ body: string, signatureInput: string, signature: string, contentDigest: string }} batch
 * @param {import('./relay.d.mts').RelaySendOptions} [options]
 */
export async function sendRelayBatch(url, batch, options = {}) {
  const invalid = (message) => ({ ...failure('invalid_argument', 'never', message), attempts: 0 });
  if (!isObject(options)) return invalid('options must be a plain object');
  if (!(url instanceof URL) && (typeof url !== 'string' || url.trim() === '')) {
    return invalid('url must be a non-empty string or URL');
  }
  const {
    fetch: doFetch = globalThis.fetch,
    timeoutMs = 30_000,
    maxAttempts = 3,
    retryDelayMs = 500,
    maxRetryDelayMs = 30_000,
    signal,
  } = options;

  const fields = [batch?.body, batch?.signatureInput, batch?.signature, batch?.contentDigest];
  if (!fields.every((f) => typeof f === 'string')) return invalid('batch must be the value of buildRelayBatch');
  const content = parseJson(batch.body);
  if (typeof content?.batchId !== 'string' || !Array.isArray(content.envelopes)) {
    return invalid('batch.body is not a relay batch');
  }
  if (typeof doFetch !== 'function') return invalid('no fetch implementation');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) return invalid('maxAttempts must be 1 or more');
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return invalid('timeoutMs must be a finite positive number');
  }
  if (typeof retryDelayMs !== 'number' || !Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    return invalid('retryDelayMs must be a finite non-negative number');
  }
  if (typeof maxRetryDelayMs !== 'number' || !Number.isFinite(maxRetryDelayMs) || maxRetryDelayMs < 0) {
    return invalid('maxRetryDelayMs must be a finite non-negative number');
  }

  const init = {
    method: 'POST',
    // A signed request is valid for one target only: never follow it elsewhere.
    redirect: 'manual',
    headers: {
      'content-type': 'application/json',
      'signature-input': batch.signatureInput,
      signature: batch.signature,
      'content-digest': batch.contentDigest,
    },
    body: batch.body,
  };
  const context = { doFetch, timeoutMs, signal, batchId: content.batchId, count: content.envelopes.length };

  for (let attempts = 1; ; attempts += 1) {
    if (signal?.aborted) {
      return { ...failure('aborted', 'same_batch', 'the send was aborted'), attempts: attempts - 1 };
    }
    const result = await attempt(url, init, context);
    if (result.ok || result.error.resend !== 'same_batch' || result.error.kind === 'aborted') {
      return { ...result, attempts };
    }
    const delay = result.error.retryAfterMs ?? retryDelayMs * 2 ** (attempts - 1);
    // A longer wait (a quota window) is the caller's to schedule.
    if (attempts >= maxAttempts || delay > maxRetryDelayMs) return { ...result, attempts };
    await pause(delay, signal);
  }
}
