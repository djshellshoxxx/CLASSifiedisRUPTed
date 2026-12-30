// Error definitions for F15.S02.M01 (PS-118) Relay Service.
import { defineErrors } from '@classrup/kernel';

export const platformRelayErrors = defineErrors({
  PLATFORM_RELAY_RUNTIME_UNSUPPORTED: { status: 500, retryable: false },
  PLATFORM_RELAY_CONFIG_INVALID: { status: 500, retryable: false },
  PLATFORM_RELAY_DRAINING: { status: 503, retryable: true },
  PLATFORM_RELAY_IDENTITY_MISSING: { status: 500, retryable: false },
  PLATFORM_RELAY_DUPLICATE_INSTANCE: { status: 500, retryable: false },
});

export type PlatformRelayErrorCode = keyof typeof platformRelayErrors.codes;
