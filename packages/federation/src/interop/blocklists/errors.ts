// F11.S03.M02 Federation Blocklists (PS-089) error catalog.
import { defineErrors, err, type AppError, type Result } from '@classrup/kernel';

export const FEDERATION_BLOCKLIST_ERRORS = defineErrors({
  FEDERATION_BLOCK_DUPLICATE: { status: 409, retryable: false },
  FEDERATION_BLOCK_SELF: { status: 422, retryable: false },
  FEDERATION_BLOCKLIST_TOO_LARGE: { status: 413, retryable: false },
  FEDERATION_BLOCK_LIMIT: { status: 409, retryable: false },
} as const);

export type FederationBlocklistErrorCode = keyof typeof FEDERATION_BLOCKLIST_ERRORS.codes;

export function blocklistError(
  code: FederationBlocklistErrorCode,
  params?: Record<string, string | number | boolean>,
): AppError {
  return FEDERATION_BLOCKLIST_ERRORS.make(code, params ? { params } : undefined);
}

export function blocklistErr<T>(
  code: FederationBlocklistErrorCode,
  params?: Record<string, string | number | boolean>,
): Result<T, AppError> {
  return err(blocklistError(code, params));
}
