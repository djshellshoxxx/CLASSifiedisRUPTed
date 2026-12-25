/** Types for the relay inbox client (`relay.mjs`). */
import type { SignedRelayBatchResult } from './index.mjs';

export type RelayEnvelopeStatus =
  | 'accepted'
  | 'buffered'
  | 'duplicate'
  | 'advisory_recorded'
  | 'quarantined'
  | 'rejected';

/** What happened to one envelope of the batch. */
export interface RelayEnvelopeOutcome {
  /** Position in the batch. */
  index: number;
  /** Empty when the envelope could not be verified. */
  cid: string;
  status: RelayEnvelopeStatus;
  code?: string;
  reason?: 'suspended' | 'location_finer_than_l2';
  /** The relay did not settle this envelope: send the batch again. */
  retryable?: true;
  chainGap?: true;
  deletion?: { cids: string[]; dueAtMs: number; pendingTarget: boolean };
}

export interface RelayBatchReply {
  batchId: string;
  relayId: string;
  /** True when these are the stored results of an earlier delivery. */
  replayed: boolean;
  results: RelayEnvelopeOutcome[];
}

/** The relay's `application/problem+json` body. */
export interface RelayProblem {
  type: string;
  title: string;
  status: number;
  code: string;
  retryable: boolean;
  messageKey: string;
  params: Record<string, unknown>;
  fields?: Array<{ path: string; code: string }>;
  correlationId: string | null;
  retryAfterMs: number | null;
}

/**
 * - `same_batch`: send the same batch id and envelopes again. Build it again if more than
 *   5 minutes have passed, because the signature goes stale.
 * - `new_batch`: build the same envelopes under a new batch id.
 * - `never`: sending it unchanged will fail again.
 */
export type RelayResend = 'same_batch' | 'new_batch' | 'never';

export interface RelaySendError {
  kind: 'problem' | 'network' | 'timeout' | 'aborted' | 'unexpected_response' | 'invalid_argument';
  resend: RelayResend;
  message: string;
  /** HTTP status, when there was a reply. */
  status: number | null;
  /** The relay's error code, for `kind: 'problem'`. */
  code: string | null;
  /** From the reply body or the `retry-after` header. */
  retryAfterMs: number | null;
  problem?: RelayProblem;
}

export type RelaySendResult =
  | { ok: true; value: RelayBatchReply; attempts: number }
  | { ok: false; error: RelaySendError; attempts: number };

export interface RelaySendOptions {
  fetch?: typeof globalThis.fetch;
  /** Per attempt. Default 30000. */
  timeoutMs?: number;
  /** Total attempts, 1 disables retries. Default 3. */
  maxAttempts?: number;
  /** First back-off when the relay names no `retry-after`; doubles each time. Default 500. */
  retryDelayMs?: number;
  /** A longer wait is returned to the caller instead of slept through. Default 30000. */
  maxRetryDelayMs?: number;
  signal?: AbortSignal;
}

export function sendRelayBatch(
  url: string | URL,
  batch: SignedRelayBatchResult,
  options?: RelaySendOptions,
): Promise<RelaySendResult>;
