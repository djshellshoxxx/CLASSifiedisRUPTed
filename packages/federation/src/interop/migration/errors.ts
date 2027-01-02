// F11.S03.M03 Account & Relay Migration (PS-090) error catalog.
import { defineErrors, err, type AppError, type Result } from '@classrup/kernel';

export const FEDERATION_MIGRATION_ERRORS = defineErrors({
  FEDERATION_MOVE_SIGNER_INVALID: { status: 403, retryable: false },
  FEDERATION_MOVE_COOLDOWN: { status: 409, retryable: false },
  FEDERATION_MOVE_TARGET_INVALID: { status: 422, retryable: false },
  FEDERATION_MOVE_VETO_INVALID: { status: 403, retryable: false },
  PRIVACY_DELETION_PENDING: { status: 409, retryable: false },
} as const);

export type FederationMigrationErrorCode = keyof typeof FEDERATION_MIGRATION_ERRORS.codes;

export function migrationError(
  code: FederationMigrationErrorCode,
  params?: Record<string, string | number | boolean>,
): AppError {
  return FEDERATION_MIGRATION_ERRORS.make(code, params ? { params } : undefined);
}

export function migrationErr<T>(
  code: FederationMigrationErrorCode,
  params?: Record<string, string | number | boolean>,
): Result<T, AppError> {
  return err(migrationError(code, params));
}
