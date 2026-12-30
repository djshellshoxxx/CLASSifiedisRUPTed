// Error definitions for F15.S03.M03 (PS-122) Relay Disaster Recovery.
import { defineErrors } from '@classrup/kernel';

export const platformRecoveryErrors = defineErrors({
  PLATFORM_RECOVERY_TARGET_INVALID: { status: 422, retryable: false },
  PLATFORM_RECOVERY_WAL_GAP: { status: 409, retryable: false },
  PLATFORM_RECOVERY_SNAPSHOT_UNVERIFIED: { status: 422, retryable: false },
  PLATFORM_RECOVERY_KEY_MISMATCH: { status: 422, retryable: false },
  PLATFORM_RECOVERY_LEDGER_MISSING: { status: 422, retryable: false },
  PLATFORM_DEADLETTER_REPLAY_LIMIT: { status: 409, retryable: false },
});

export type PlatformRecoveryErrorCode = keyof typeof platformRecoveryErrors.codes;
