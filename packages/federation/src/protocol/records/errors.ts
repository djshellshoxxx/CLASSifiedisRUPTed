// F11.S01.M02 Federated Record Store & Verification Pipeline (PS-084) error catalog.
import { defineErrors, err, type AppError, type Result } from '@classrup/kernel';

export const FEDERATION_RECORDS_ERRORS = defineErrors({
  FEDERATION_BATCH_TOO_LARGE: { status: 413, retryable: false },
  FEDERATION_NOT_ACCEPTED: { status: 422, retryable: false },
  FEDERATION_RECORD_TIME_INVALID: { status: 422, retryable: false },
  FEDERATION_TOMBSTONED: { status: 410, retryable: false },
  FEDERATION_ORIGIN_MISMATCH: { status: 403, retryable: false },
  FEDERATION_TOMBSTONE_UNAUTHORIZED: { status: 403, retryable: false },
  FEDERATION_AUTHOR_NOT_OWNED: { status: 403, retryable: false },
  FEDERATION_CURRENCY_NOT_ALLOWED: { status: 422, retryable: false },
} as const);

export type FederationRecordsErrorCode = keyof typeof FEDERATION_RECORDS_ERRORS.codes;

export function recordsError(
  code: FederationRecordsErrorCode,
  params?: Record<string, string | number | boolean>,
): AppError {
  return FEDERATION_RECORDS_ERRORS.make(code, params ? { params } : undefined);
}

export function recordsErr<T>(
  code: FederationRecordsErrorCode,
  params?: Record<string, string | number | boolean>,
): Result<T, AppError> {
  return err(recordsError(code, params));
}
