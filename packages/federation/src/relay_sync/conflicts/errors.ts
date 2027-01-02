// F11.S02.M03 Conflict Detection & Resolution (PS-086) error catalog.
import { defineErrors, err, type AppError, type Result } from '@classrup/kernel';

export const FEDERATION_CONFLICT_ERRORS = defineErrors({
  FEDERATION_CONFLICT_INVALID_RESOLUTION: { status: 422, retryable: false },
  FEDERATION_CONFLICT_NOT_AUTO_RESOLVABLE: { status: 409, retryable: false },
  FEDERATION_CONFLICT_AUTHOR_LIMIT: { status: 429, retryable: false },
} as const);

export type FederationConflictErrorCode = keyof typeof FEDERATION_CONFLICT_ERRORS.codes;

export function conflictError(
  code: FederationConflictErrorCode,
  params?: Record<string, string | number | boolean>,
): AppError {
  return FEDERATION_CONFLICT_ERRORS.make(code, params ? { params } : undefined);
}

export function conflictErr<T>(
  code: FederationConflictErrorCode,
  params?: Record<string, string | number | boolean>,
): Result<T, AppError> {
  return err(conflictError(code, params));
}
