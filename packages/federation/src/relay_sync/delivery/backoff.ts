// F11.S02.M01 Delivery exponential backoff (IDM-4), circuit breaker, and RFC 9421 signed batch preparation.
import { appError, err, fullJitterDelay, ok, type AppError, type Result } from '@classrup/kernel';
import {
  canonicalizeBytes,
  sha256Base64url,
  signRequest,
  type ProtocolEnvelope,
  type RequestProfile,
  type SignedHttpRequestHeaders,
} from '../../protocol/signatures/index.ts';
import { recordsErr } from '../../protocol/records/index.ts';

export const DELIVERY_MAX_BATCH_ENVELOPES = 100;
export const DELIVERY_MAX_BATCH_BYTES = 4_194_304;
export const DELIVERY_BACKOFF_BASE_MS = 500;
export const DELIVERY_BACKOFF_CAP_MS = 30_000;
export const DELIVERY_MAX_ATTEMPTS_PER_ROUND = 6;
/** Scheduled retry rounds after a round's 6 attempts exhaust: 1m, 15m, 1h, 6h, 24h. */
export const DELIVERY_ROUND_DELAYS_MS: readonly number[] = [
  60_000,
  15 * 60_000,
  3_600_000,
  6 * 3_600_000,
  24 * 3_600_000,
];
export const DELIVERY_MAX_ROUNDS = DELIVERY_ROUND_DELAYS_MS.length;

export interface DeliveryBackoffDecision {
  readonly exhausted: boolean;
  readonly delayMs: number;
  readonly nextAttempts: number;
  readonly nextRoundsCompleted: number;
}

/**
 * Computes next retry delay per CTR-IDM-001 IDM-4 and F11.S02.M01:
 * - Within a round (attempts 1..5): exponential backoff base 500 ms, cap 30 s, full jitter.
 * - After 6 attempts in a round: advance to next scheduled round (1m, 15m, 1h, 6h, 24h).
 * - After 5 rounds exhausted: marks `exhausted: true`.
 */
export function computeDeliveryBackoff(
  currentAttempts: number,
  currentRoundsCompleted: number,
  random: () => number = Math.random,
): DeliveryBackoffDecision {
  const nextAttempts = currentAttempts + 1;
  const attemptsInRound = ((nextAttempts - 1) % DELIVERY_MAX_ATTEMPTS_PER_ROUND) + 1;
  if (attemptsInRound < DELIVERY_MAX_ATTEMPTS_PER_ROUND) {
    const delayMs = Math.max(
      1,
      fullJitterDelay(attemptsInRound, random, { baseMs: DELIVERY_BACKOFF_BASE_MS, capMs: DELIVERY_BACKOFF_CAP_MS }),
    );
    return {
      exhausted: false,
      delayMs,
      nextAttempts,
      nextRoundsCompleted: currentRoundsCompleted,
    };
  }
  const nextRoundsCompleted = currentRoundsCompleted + 1;
  if (nextRoundsCompleted > DELIVERY_MAX_ROUNDS) {
    return {
      exhausted: true,
      delayMs: 0,
      nextAttempts,
      nextRoundsCompleted: DELIVERY_MAX_ROUNDS,
    };
  }
  const roundDelay = DELIVERY_ROUND_DELAYS_MS[nextRoundsCompleted - 1] ?? DELIVERY_ROUND_DELAYS_MS[DELIVERY_ROUND_DELAYS_MS.length - 1]!;
  return {
    exhausted: false,
    delayMs: roundDelay,
    nextAttempts,
    nextRoundsCompleted,
  };
}

export type CircuitStatus = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerState {
  readonly destinationId: string;
  readonly status: CircuitStatus;
  readonly consecutiveFailures: number;
  readonly halfOpenSuccesses: number;
  readonly openedAtMs?: number;
  readonly nextProbeAtMs?: number;
}

export interface CircuitBreakerConfig {
  /** Consecutive transport failures before opening the circuit. Default 5. */
  readonly failureThreshold?: number;
  /** Cooldown before transitioning open -> half_open. Default 60 s. */
  readonly cooldownMs?: number;
  /** Consecutive successes in half_open required to close the circuit. Default 2. */
  readonly halfOpenSuccessThreshold?: number;
}

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_HALF_OPEN_SUCCESSES = 2;

export function initialCircuitState(destinationId: string): CircuitBreakerState {
  return {
    destinationId,
    status: 'closed',
    consecutiveFailures: 0,
    halfOpenSuccesses: 0,
  };
}

/** Returns whether dispatch may send a request now, plus the effective circuit state (open -> half_open after cooldown). */
export function evaluateCircuit(
  state: CircuitBreakerState,
  nowMs: number,
): { readonly allowed: boolean; readonly state: CircuitBreakerState; readonly retryAfterMs?: number } {
  if (state.status === 'closed') return { allowed: true, state };
  if (state.status === 'half_open') return { allowed: true, state };
  const probeAt = state.nextProbeAtMs ?? nowMs;
  if (nowMs >= probeAt) {
    return {
      allowed: true,
      state: { ...state, status: 'half_open', halfOpenSuccesses: 0 },
    };
  }
  return {
    allowed: false,
    state,
    retryAfterMs: Math.max(1000, probeAt - nowMs),
  };
}

export function recordCircuitSuccess(
  state: CircuitBreakerState,
  config: CircuitBreakerConfig = {},
): CircuitBreakerState {
  const needed = config.halfOpenSuccessThreshold ?? DEFAULT_HALF_OPEN_SUCCESSES;
  if (state.status === 'half_open') {
    const successes = state.halfOpenSuccesses + 1;
    if (successes >= needed) return initialCircuitState(state.destinationId);
    return { ...state, halfOpenSuccesses: successes };
  }
  return initialCircuitState(state.destinationId);
}

export function recordCircuitFailure(
  state: CircuitBreakerState,
  nowMs: number,
  config: CircuitBreakerConfig = {},
): CircuitBreakerState {
  const threshold = config.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
  const cooldownMs = config.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const failures = state.consecutiveFailures + 1;
  if (state.status === 'half_open' || failures >= threshold) {
    return {
      destinationId: state.destinationId,
      status: 'open',
      consecutiveFailures: failures,
      halfOpenSuccesses: 0,
      openedAtMs: nowMs,
      nextProbeAtMs: nowMs + cooldownMs,
    };
  }
  return {
    ...state,
    status: 'closed',
    consecutiveFailures: failures,
    halfOpenSuccesses: 0,
  };
}

export interface PrepareSignedBatchInput {
  readonly batchId: string;
  readonly envelopes: readonly ProtocolEnvelope[];
  readonly targetUri: string;
  readonly signingKey: Uint8Array;
  readonly keyId: string;
  readonly nowMs: number;
  readonly profile?: RequestProfile;
}

export interface PreparedSignedBatch {
  readonly batchId: string;
  readonly targetUri: string;
  readonly body: string;
  readonly headers: SignedHttpRequestHeaders & { readonly 'Idempotency-Key': string; readonly 'Content-Type': string };
  readonly envelopes: readonly ProtocolEnvelope[];
  /** Per-cid sha256-<base64url> digest of exact canonical envelope bytes for receipt verification (V05). */
  readonly sentDigests: Readonly<Record<string, string>>;
}

const UTF8_ENCODER = new TextEncoder();

/**
 * Builds and signs a relay-to-relay or device-to-relay batch (`POST /fed/v1/inbox`) using RFC 9421 `signRequest`
 * with `nonce = batchId` and `Idempotency-Key = batchId`. Enforces 1..100 envelopes and <= 4 MiB body cap.
 */
export function prepareSignedBatch(input: PrepareSignedBatchInput): Result<PreparedSignedBatch, AppError> {
  if (!input.batchId || input.envelopes.length === 0) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'envelopes', code: 'empty_batch' }] }));
  }
  if (input.envelopes.length > DELIVERY_MAX_BATCH_ENVELOPES) {
    return recordsErr('FEDERATION_BATCH_TOO_LARGE', { maxEnvelopes: DELIVERY_MAX_BATCH_ENVELOPES });
  }
  const body = JSON.stringify({ batchId: input.batchId, envelopes: input.envelopes });
  const byteLen = UTF8_ENCODER.encode(body).byteLength;
  if (byteLen > DELIVERY_MAX_BATCH_BYTES) {
    return recordsErr('FEDERATION_BATCH_TOO_LARGE', { maxBytes: DELIVERY_MAX_BATCH_BYTES });
  }

  const signedHeaders = signRequest(
    { method: 'POST', targetUri: input.targetUri, body },
    input.signingKey,
    input.keyId,
    input.batchId,
    input.nowMs,
    { profile: input.profile ?? 'relay' },
  );
  if (!signedHeaders.ok) return signedHeaders;

  const sentDigests: Record<string, string> = {};
  for (const env of input.envelopes) {
    sentDigests[env.cid] = `sha256-${sha256Base64url(canonicalizeBytes(env))}`;
  }

  return ok({
    batchId: input.batchId,
    targetUri: input.targetUri,
    body,
    headers: {
      ...signedHeaders.value,
      'Idempotency-Key': input.batchId,
      'Content-Type': 'application/json; charset=utf-8',
    },
    envelopes: input.envelopes,
    sentDigests,
  });
}

/** Splits an array of envelopes into bounded batches of <= 100 items and <= 4 MiB JSON body each. */
export function splitIntoBoundedBatches(envelopes: readonly ProtocolEnvelope[]): ProtocolEnvelope[][] {
  const batches: ProtocolEnvelope[][] = [];
  let current: ProtocolEnvelope[] = [];
  let currentBytes = 64; // framing overhead for {"batchId":"...","envelopes":[]}
  for (const env of envelopes) {
    const size = UTF8_ENCODER.encode(JSON.stringify(env)).byteLength + 1;
    if (current.length > 0 && (current.length >= DELIVERY_MAX_BATCH_ENVELOPES || currentBytes + size > DELIVERY_MAX_BATCH_BYTES)) {
      batches.push(current);
      current = [];
      currentBytes = 64;
    }
    current.push(env);
    currentBytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
