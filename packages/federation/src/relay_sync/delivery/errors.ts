// F11.S02.M01 Outbound Delivery & Sync (PS-088) error catalog.
import { defineErrors, err, type AppError, type Result } from '@classrup/kernel';

export const FEDERATION_DELIVERY_ERRORS = defineErrors({
  FEDERATION_DESTINATION_INVALID: { status: 422, retryable: false },
  FEDERATION_RECEIPT_INVALID: { status: 422, retryable: false },
  FEDERATION_RECIPIENT_UNRESOLVED: { status: 409, retryable: true },
} as const);

export type FederationDeliveryErrorCode = keyof typeof FEDERATION_DELIVERY_ERRORS.codes;

export function deliveryError(
  code: FederationDeliveryErrorCode,
  params?: Record<string, string | number | boolean>,
): AppError {
  return FEDERATION_DELIVERY_ERRORS.make(code, params ? { params } : undefined);
}

export function deliveryErr<T>(
  code: FederationDeliveryErrorCode,
  params?: Record<string, string | number | boolean>,
): Result<T, AppError> {
  return err(deliveryError(code, params));
}
