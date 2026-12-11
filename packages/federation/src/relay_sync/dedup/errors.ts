import { defineErrors, err, type AppError, type Result } from '@classrup/kernel';

export const FEDERATION_DEDUP_ERRORS = defineErrors({
  FEDERATION_GAP_TOO_LARGE: { status: 422, retryable: false },
  FEDERATION_BUFFER_FULL: { status: 429, retryable: true },
} as const);

export type FederationDedupErrorCode = keyof typeof FEDERATION_DEDUP_ERRORS.codes;

export function dedupError(
  code: FederationDedupErrorCode,
  params?: Readonly<Record<string, string | number | boolean>>,
): AppError {
  return FEDERATION_DEDUP_ERRORS.make(code, params !== undefined ? { params: { ...params } } : undefined);
}

export function dedupErr<T>(
  code: FederationDedupErrorCode,
  params?: Readonly<Record<string, string | number | boolean>>,
): Result<T, AppError> {
  return err(dedupError(code, params));
}
