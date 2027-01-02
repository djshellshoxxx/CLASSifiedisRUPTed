// Error definitions for F16.S02.M02 (PS-129) key registry and revocation.
import { defineErrors } from '@classrup/kernel';

export const securityKeyManagementErrors = defineErrors({
  SECURITY_KEY_UNAUTHORIZED: { status: 403, retryable: false },
  SECURITY_KEY_LIMIT: { status: 409, retryable: false },
  SECURITY_REVOCATION_LIST_STALE: { status: 409, retryable: false },
});

export type SecurityKeyManagementErrorCode = keyof typeof securityKeyManagementErrors.codes;
