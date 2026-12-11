// Error registry for F16.S01.M02 (PS-127) secrets handling.
import { defineErrors } from '@classrup/kernel';

export const securitySecretErrors = defineErrors({
  SECURITY_SECRET_MISSING: { status: 500, retryable: false },
  SECURITY_SECRET_AMBIGUOUS: { status: 500, retryable: false },
  SECURITY_SECRET_PERMISSIONS: { status: 500, retryable: false },
  SECURITY_SECRET_WEAK: { status: 500, retryable: false },
  SECURITY_SECRET_LEAK_DETECTED: { status: 500, retryable: false },
});

export type SecuritySecretErrorCode = keyof typeof securitySecretErrors.codes;
