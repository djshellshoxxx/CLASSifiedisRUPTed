// F11.S03.M01 Peer Allowlist, Quotas & Health (PS-091) error catalog.
import { defineErrors, err, type AppError, type Result } from '@classrup/kernel';

export const FEDERATION_TRUST_ERRORS = defineErrors({
  FEDERATION_PEER_URL_INVALID: { status: 422, retryable: false },
  FEDERATION_KEY_MISMATCH: { status: 409, retryable: false },
  FEDERATION_PEER_LIMIT: { status: 409, retryable: false },
  FEDERATION_PEER_NOT_ALLOWED: { status: 403, retryable: false },
  FEDERATION_QUOTA_EXCEEDED: { status: 429, retryable: true },
} as const);

export type FederationTrustErrorCode = keyof typeof FEDERATION_TRUST_ERRORS.codes;

export function trustError(
  code: FederationTrustErrorCode,
  extra?: { readonly params?: Record<string, string | number | boolean>; readonly retryAfterMs?: number },
): AppError {
  return FEDERATION_TRUST_ERRORS.make(code, extra);
}

export function trustErr<T>(
  code: FederationTrustErrorCode,
  extra?: { readonly params?: Record<string, string | number | boolean>; readonly retryAfterMs?: number },
): Result<T, AppError> {
  return err(trustError(code, extra));
}
