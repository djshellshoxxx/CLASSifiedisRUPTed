import { appError, defineErrors, err, type AppError, type Result } from '@classrup/kernel';

export const FEDERATION_PORTABLE_ERRORS = defineErrors({
  FEDERATION_NOT_OPTED_IN: { status: 403, retryable: false },
  FEDERATION_EXPORT_FORBIDDEN_FIELD: { status: 422, retryable: false },
  FEDERATION_PAYLOAD_INVALID: { status: 422, retryable: false },
  FEDERATION_SIGNER_ROLE_INVALID: { status: 422, retryable: false },
} as const);

const DISCOVERY_COMPAT_ERRORS = defineErrors({
  DISCOVERY_PRECISION_FORBIDDEN: { status: 422, retryable: false },
} as const);

export type FederationPortableErrorCode = keyof typeof FEDERATION_PORTABLE_ERRORS.codes;

export function portableError(
  code: FederationPortableErrorCode,
  params?: Readonly<Record<string, string | number | boolean>>,
  fields?: readonly { path: string; code: string }[],
): AppError {
  return FEDERATION_PORTABLE_ERRORS.make(code, {
    ...(params !== undefined ? { params: { ...params } } : {}),
    ...(fields !== undefined ? { fields: [...fields] } : {}),
  });
}

export function portableErr<T>(
  code: FederationPortableErrorCode,
  params?: Readonly<Record<string, string | number | boolean>>,
  fields?: readonly { path: string; code: string }[],
): Result<T, AppError> {
  return err(portableError(code, params, fields));
}

export function precisionForbiddenErr<T>(field: string): Result<T, AppError> {
  return err(DISCOVERY_COMPAT_ERRORS.make('DISCOVERY_PRECISION_FORBIDDEN', { params: { field } }));
}

export function payloadTooLargeErr<T>(maxBytes: number): Result<T, AppError> {
  return err(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes } }));
}

export function unsupportedSchemaVersionErr<T>(typeOrVersion: string): Result<T, AppError> {
  return err(appError('UNSUPPORTED_SCHEMA_VERSION', { params: { target: typeOrVersion } }));
}
